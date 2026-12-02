//! Commands that outlive the call's execs (protocol 2, `Begin.detachMs > 0`).
//!
//! The exec'd `remote-exec session` forks at Begin: the child, the **keeper**, `setsid`s and becomes
//! the session proper (lock, push, baseline, the command, pull), serving requests on a control
//! socket, `<run_dir>/<id>.ctl`; the parent stays the exec and only **relays** bytes between its
//! stdio and that socket. The keeper doesn't die with the relay: when the control connection
//! closes (the host's Durable Object was reset, say) it **detaches**, keeps the command running,
//! and waits `detachMs` for `remote-exec session --id <id> --attach`, a new relay, to send
//! `Reattach`. Last connection wins: a new one shuts the old one down.
//!
//! The command writes to the keeper's pipes, not the platform's. A pump per stream appends what it
//! writes to `<state_dir>/jobs/<id>/{stdout,stderr}` and senders copy the spool, from the offsets
//! the host asked for, to the descriptors of whichever `remote-exec run` is attached. So output is
//! never lost while nobody listens, and a reattached host gets it exactly once. Past `SPOOL_CAP`
//! bytes not yet delivered, the pump stops reading and the command blocks, as it would on a full
//! pipe.

use crate::procs;
use crate::proto::exec_capnp::{response, session_to_run};
use crate::proto::to_bytes;
use crate::sock;
use crate::util::{log, private_dir, run_dir, state_dir, Error, Res};
use capnp::message::Builder;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Write};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::fs::{FileExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

const CHUNK: usize = 64 * 1024;
/// Undelivered bytes per stream before the command is made to wait.
const SPOOL_CAP: u64 = 64 * 1024 * 1024;
const GRACE: Duration = Duration::from_secs(2);

pub fn ctl_path(id: &str) -> PathBuf {
    run_dir().join(format!("{id}.ctl"))
}

/// The keeper's pid, while it runs: how a second `Begin` for the same id tells it's taken.
pub fn keeper_path(id: &str) -> PathBuf {
    run_dir().join(format!("{id}.keeper"))
}

/// Whether a keeper for `id` is running: its pidfile names a live remote-exec, not a zombie.
/// Connecting to its control socket would tell too, but would take the keeper from its host.
pub fn keeper_alive(id: &str) -> bool {
    let Ok(pid) = fs::read_to_string(keeper_path(id)) else {
        return false;
    };
    let Ok(stat) = fs::read_to_string(format!("/proc/{}/stat", pid.trim())) else {
        return false;
    };
    // "pid (comm) state ...": comm is the binary's name cut to 15 bytes, "remote-exec" whole.
    let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else {
        return false;
    };
    let state = stat[close + 1..].split_whitespace().next();
    stat[open + 1..close].starts_with("remote-exec") && state != Some("Z") && state != Some("X")
}

pub fn job_dir(id: &str) -> PathBuf {
    state_dir().join("jobs").join(id)
}

/// Fork the keeper. Returns, in the keeper only, the control listener and the relay's connection;
/// the parent relays `stdin` (with whatever it has buffered already) and exits.
pub fn split(id: &str, stdin: BufReader<io::Stdin>) -> Res<(UnixListener, UnixStream)> {
    private_dir(&run_dir())?;
    // Ids may be the host's idempotency key: a host that lost its answer (it restarted while the
    // command started) begins again with the same one, and must reattach rather than run the
    // command twice.
    if keeper_alive(id) {
        return Err(Error::new(
            "exists",
            format!("a keeper already runs job {id}: reattach to it"),
        ));
    }
    let path = ctl_path(id);
    let _ = fs::remove_file(&path);
    let listener = UnixListener::bind(&path)?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    // No threads yet, so fork is safe.
    match unsafe { libc::fork() } {
        -1 => Err(io::Error::last_os_error().into()),
        0 => {
            unsafe {
                // Out of the exec's session and process group, and not its subreaper's concern:
                // whatever ends the exec mustn't end us.
                libc::setsid();
                libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
                // The exec's stdout must reach EOF when the relay exits, so let go of it. stderr
                // stays the host's log until we detach.
                let null = libc::open(c"/dev/null".as_ptr(), libc::O_RDWR);
                libc::dup2(null, 0);
                libc::dup2(null, 1);
                if null > 2 {
                    libc::close(null);
                }
            }
            drop(stdin);
            let (conn, _) = listener.accept()?;
            Ok((listener, conn))
        }
        child => {
            let _ = fs::write(keeper_path(id), child.to_string());
            drop(listener);
            let code = match UnixStream::connect(&path) {
                Ok(conn) => relay(conn, stdin),
                Err(e) => {
                    eprintln!("remote-exec session: can't reach the keeper: {e}");
                    1
                }
            };
            std::process::exit(code);
        }
    }
}

/// `remote-exec session --id <id> --attach`: a relay to a keeper that's already there, or a
/// `gone` error in the session protocol when there's none (the container or its keeper was
/// replaced, or the job ended).
pub fn attach(id: &str) -> i32 {
    match UnixStream::connect(ctl_path(id)) {
        Ok(conn) => relay(conn, BufReader::new(io::stdin())),
        Err(e) => {
            let why = match e.raw_os_error() {
                Some(libc::ENOENT) => "no such job: the container was replaced, or the job ended".to_string(),
                Some(libc::ECONNREFUSED) => "the job's keeper is gone".to_string(),
                _ => format!("can't reach the job's keeper: {e}"),
            };
            let mut message = Builder::new_default();
            let mut err = message.init_root::<response::Builder>().init_error();
            err.set_code("gone");
            err.set_message(why.as_str());
            err.set_errno(e.raw_os_error().unwrap_or(0));
            let mut out = io::stdout();
            let _ = capnp::serialize::write_message(&mut out, &message);
            let _ = out.flush();
            1
        }
    }
}

/// Append to a spool. A write that would take it past `REMOTE_EXEC_TEST_SPOOL_MAX` bytes fails as
/// on a full disk, for tests, like the other `REMOTE_EXEC_*` overrides; it can only lose output.
fn spool_write(mut file: &File, bytes: &[u8]) -> io::Result<()> {
    if let Some(max) = std::env::var("REMOTE_EXEC_TEST_SPOOL_MAX")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
    {
        if file.metadata()?.len() + bytes.len() as u64 > max {
            return Err(io::Error::from_raw_os_error(libc::ENOSPC));
        }
    }
    file.write_all(bytes)
}

/// Answer a control connection with an error, unread, and close it.
pub fn refuse(mut conn: UnixStream, code: &str, why: &str) {
    let mut message = Builder::new_default();
    let mut err = message.init_root::<response::Builder>().init_error();
    err.set_code(code);
    err.set_message(why);
    let _ = capnp::serialize::write_message(&mut conn, &message);
    let _ = conn.flush();
    let _ = conn.shutdown(std::net::Shutdown::Both);
}

/// Copy stdin to the keeper and the keeper to stdout, until the keeper closes its end.
fn relay(conn: UnixStream, mut stdin: BufReader<io::Stdin>) -> i32 {
    let mut up = match conn.try_clone() {
        Ok(c) => c,
        Err(_) => return 1,
    };
    std::thread::spawn(move || {
        let mut buf = vec![0u8; CHUNK];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if up.write_all(&buf[..n]).is_err() {
                        break;
                    }
                }
            }
        }
        // The host is gone, or closed on purpose: the keeper decides which.
        let _ = up.shutdown(std::net::Shutdown::Write);
    });
    let mut down = conn;
    let mut out = io::stdout().lock();
    let mut buf = vec![0u8; CHUNK];
    loop {
        match down.read(&mut buf) {
            Ok(0) | Err(_) => return 0,
            Ok(n) => {
                if out.write_all(&buf[..n]).and_then(|_| out.flush()).is_err() {
                    return 0;
                }
            }
        }
    }
}

/// Accept control connections for the keeper's lifetime. Each new one shuts the current one down,
/// so the keeper's read of it ends and it picks up the new one.
pub fn accept_loop(
    listener: UnixListener,
    current: Arc<Mutex<Option<UnixStream>>>,
    tx: std::sync::mpsc::Sender<UnixStream>,
) {
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(conn) = conn else { continue };
            if let Some(old) = current.lock().unwrap().take() {
                log("superseded", "a new control connection");
                let _ = old.shutdown(std::net::Shutdown::Both);
            }
            if tx.send(conn).is_err() {
                break;
            }
        }
    });
}

/// From now on, log to the job's directory: the host's stderr pipe may have no reader any more.
pub fn log_to_file(id: &str) {
    let path = job_dir(id).join("log");
    if let Ok(file) = OpenOptions::new().create(true).append(true).open(path) {
        unsafe {
            libc::dup2(file.as_raw_fd(), 2);
        }
    }
}

#[derive(PartialEq, Clone, Copy)]
enum Sent {
    Done,
    Cancelled,
}

struct State {
    len: [u64; 2],
    /// Bytes the command wrote that couldn't be spooled, and why: its output is incomplete.
    lost: [u64; 2],
    lost_why: Option<String>,
    closed: [bool; 2],
    delivered: [u64; 2],
    exit: Option<i32>,
    /// Bumped on every attach; senders of an older attachment stop.
    gen: u64,
    run: Option<Arc<OwnedFd>>,
}

/// The most a command's stdin can carry in its RunSpec.
pub const MAX_STDIN: usize = 1024 * 1024;

/// How the keeper wires the command's stdio, besides its own stdout pipe.
#[derive(Default)]
pub struct KeepIo {
    /// Written to the command's stdin, which is then closed; empty means /dev/null.
    pub stdin: Vec<u8>,
    /// The command's stderr is its stdout pipe: one spool, in the order it wrote them.
    pub merge_stderr: bool,
}

pub struct Job {
    pub pid: i32,
    pub done: Arc<AtomicBool>,
    dir: PathBuf,
    spool: [File; 2],
    state: Mutex<State>,
    cv: Condvar,
}

impl Job {
    /// Start the command on our pipes, with `io.stdin` (or /dev/null) as stdin. Returns the job and
    /// its supervisor, which yields the exit code once the command and everything it left behind
    /// are gone.
    pub fn start(id: &str, spec: &procs::Spec, io: &KeepIo) -> Res<(Arc<Job>, JoinHandle<i32>)> {
        let dir = job_dir(id);
        // split() refused an id a live keeper has, so anything there is a dead keeper's.
        let _ = fs::remove_dir_all(&dir);
        private_dir(&dir)?;
        let open = |name: &str| {
            OpenOptions::new()
                .create(true)
                .read(true)
                .append(true)
                .open(dir.join(name))
        };
        let spool = [open("stdout")?, open("stderr")?];
        let (out_r, out_w) = nix::unistd::pipe2(nix::fcntl::OFlag::O_CLOEXEC)?;
        // Merged, stderr is stdout's pipe, and the stderr spool stays empty.
        let (err_r, err_w) = if io.merge_stderr {
            (None, out_w.try_clone()?)
        } else {
            let (r, w) = nix::unistd::pipe2(nix::fcntl::OFlag::O_CLOEXEC)?;
            (Some(r), w)
        };
        let (stdin, feed) = if io.stdin.is_empty() {
            (File::open("/dev/null")?.into(), None)
        } else {
            let (r, w) = nix::unistd::pipe2(nix::fcntl::OFlag::O_CLOEXEC)?;
            (r, Some(w))
        };
        let pid = procs::spawn(spec, [stdin, out_w, err_w])?;
        if let Some(w) = feed {
            // A command that stops reading early closes the pipe: SIGPIPE is ignored, so the
            // write just fails, and the rest is dropped.
            let data = io.stdin.clone();
            std::thread::spawn(move || {
                let _ = File::from(w).write_all(&data);
            });
        }
        let _ = fs::write(dir.join("pid"), pid.to_string());
        let job = Arc::new(Job {
            pid,
            done: Arc::new(AtomicBool::new(false)),
            dir,
            spool,
            state: Mutex::new(State {
                len: [0, 0],
                lost: [0, 0],
                lost_why: None,
                closed: [false, err_r.is_none()],
                delivered: [0, 0],
                exit: None,
                gen: 0,
                run: None,
            }),
            cv: Condvar::new(),
        });
        for (s, r) in [(0, Some(out_r)), (1, err_r)] {
            let Some(r) = r else { continue };
            let job = job.clone();
            std::thread::spawn(move || job.pump(s, File::from(r)));
        }
        let supervisor = {
            let job = job.clone();
            std::thread::spawn(move || {
                let code = procs::wait_exit(pid);
                procs::terminate_rest(pid, GRACE);
                job.done.store(true, Ordering::SeqCst);
                let _ = fs::write(job.dir.join("status"), code.to_string());
                job.state.lock().unwrap().exit = Some(code);
                job.cv.notify_all();
                code
            })
        };
        Ok((job, supervisor))
    }

    /// (stdout length, stderr length, exit code) so far.
    /// Why the command's output is incomplete, if some of it couldn't be spooled.
    pub fn lost(&self) -> Option<String> {
        let st = self.state.lock().unwrap();
        let why = st.lost_why.as_ref()?;
        Some(format!(
            "the command's output is incomplete: {} bytes of stdout and {} of stderr couldn't be written to the container's spool ({why})",
            st.lost[0], st.lost[1]
        ))
    }

    pub fn status(&self) -> (u64, u64, Option<i32>) {
        let st = self.state.lock().unwrap();
        (st.len[0], st.len[1], st.exit)
    }

    fn pump(&self, s: usize, mut pipe: File) {
        let mut buf = vec![0u8; CHUNK];
        loop {
            let n = match pipe.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            {
                let mut st = self.state.lock().unwrap();
                // Once a write failed, nothing more is spooled, so offsets stay true; the rest is
                // read and counted, so the command isn't blocked on a pipe nobody empties.
                if st.lost_why.is_some() {
                    st.lost[s] += n as u64;
                    continue;
                }
                while st.len[s].saturating_sub(st.delivered[s]) > SPOOL_CAP {
                    st = self.cv.wait(st).unwrap();
                }
            }
            if let Err(e) = spool_write(&self.spool[s], &buf[..n]) {
                log("spool", &format!("can't write the spool: {e}"));
                // A partial write may have landed: truncate to what's counted, so a reader never
                // gets bytes past it.
                let mut st = self.state.lock().unwrap();
                let _ = self.spool[s].set_len(st.len[s]);
                st.lost[s] += n as u64;
                st.lost_why = Some(e.to_string());
                continue;
            }
            self.state.lock().unwrap().len[s] += n as u64;
            self.cv.notify_all();
        }
        self.state.lock().unwrap().closed[s] = true;
        self.cv.notify_all();
    }

    fn current(&self, gen: u64) -> bool {
        self.state.lock().unwrap().gen == gen
    }

    /// Attach a `run`: its connection and its stdout and stderr, from the given offsets. A previous
    /// attachment stops and its `run` is told to go.
    pub fn attach(self: &Arc<Self>, conn: OwnedFd, out: OwnedFd, err: OwnedFd, from: (u64, u64)) {
        let conn = Arc::new(conn);
        let gen = {
            let mut st = self.state.lock().unwrap();
            st.gen += 1;
            if let Some(old) = st.run.replace(conn.clone()) {
                unsafe {
                    libc::shutdown(old.as_raw_fd(), libc::SHUT_RDWR);
                }
            }
            st.delivered = [from.0, from.1];
            st.gen
        };
        self.cv.notify_all();
        let senders: Vec<JoinHandle<Sent>> = [(0usize, out, from.0), (1, err, from.1)]
            .into_iter()
            .map(|(s, fd, pos)| {
                let job = self.clone();
                std::thread::spawn(move || job.send(gen, s, fd, pos))
            })
            .collect();
        // Finisher: once both streams are delivered and the command has exited, tell run its
        // status. A superseded attachment says nothing.
        {
            let job = self.clone();
            let conn = conn.clone();
            std::thread::spawn(move || {
                let mut cancelled = false;
                for s in senders {
                    cancelled |= s.join().unwrap_or(Sent::Cancelled) == Sent::Cancelled;
                }
                if cancelled {
                    return;
                }
                let code = {
                    let mut st = job.state.lock().unwrap();
                    loop {
                        if st.gen != gen {
                            return;
                        }
                        if let Some(code) = st.exit {
                            break code;
                        }
                        st = job.cv.wait(st).unwrap();
                    }
                };
                let mut message = Builder::new_default();
                message.init_root::<session_to_run::Builder>().set_exited(code);
                let _ = sock::send(conn.as_raw_fd(), &to_bytes(&message), &[]);
            });
        }
        // run → keeper: forwarded signals. Its EOF only detaches: the command carries on.
        {
            let job = self.clone();
            std::thread::spawn(move || loop {
                match sock::recv(conn.as_raw_fd()) {
                    Ok((bytes, _)) if bytes.is_empty() => {
                        if job.current(gen) && !job.done.load(Ordering::SeqCst) {
                            log("run-gone", "detached; the command carries on");
                        }
                        break;
                    }
                    Ok((bytes, _)) => {
                        let signal = crate::proto::from_bytes(&bytes).ok().and_then(|m| {
                            use crate::proto::exec_capnp::run_to_session;
                            match m.get_root::<run_to_session::Reader>().ok()?.which().ok()? {
                                run_to_session::Which::Signal(s) => Some(s),
                                _ => None,
                            }
                        });
                        if let Some(s) = signal {
                            if !job.done.load(Ordering::SeqCst) && (1..=64).contains(&s) {
                                procs::signal_tree(job.pid, s as i32, s as i32 == libc::SIGKILL);
                            }
                        }
                    }
                    Err(_) => break,
                }
            });
        }
    }

    /// Copy stream `s` of the spool, from `pos`, to `fd` until it's closed and delivered. A reader
    /// that went away (EPIPE) gets nothing more, but the stream still counts as delivered.
    fn send(&self, gen: u64, s: usize, fd: OwnedFd, mut pos: u64) -> Sent {
        unsafe {
            let flags = libc::fcntl(fd.as_raw_fd(), libc::F_GETFL);
            libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK);
        }
        let mut broken = false;
        let mut buf = vec![0u8; CHUNK];
        loop {
            let (end, closed) = {
                let mut st = self.state.lock().unwrap();
                loop {
                    if st.gen != gen {
                        return Sent::Cancelled;
                    }
                    if st.len[s] > pos || st.closed[s] {
                        break (st.len[s], st.closed[s]);
                    }
                    st = self.cv.wait(st).unwrap();
                }
            };
            if pos >= end && closed {
                return Sent::Done;
            }
            let n = ((end - pos) as usize).min(CHUNK);
            if !broken {
                match self.spool[s].read_at(&mut buf[..n], pos) {
                    Ok(0) | Err(_) => return Sent::Done,
                    Ok(read) => match write_all(fd.as_raw_fd(), &buf[..read], || self.current(gen)) {
                        Ok(()) => pos += read as u64,
                        Err(WriteEnd::Cancelled) => return Sent::Cancelled,
                        Err(WriteEnd::Broken) => {
                            broken = true;
                            pos = end;
                        }
                    },
                }
            } else {
                pos = end;
            }
            let mut st = self.state.lock().unwrap();
            if st.gen == gen {
                st.delivered[s] = pos;
            }
            drop(st);
            self.cv.notify_all();
        }
    }

    /// Remove the spool: nothing can attach once the keeper is gone.
    pub fn remove(&self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

enum WriteEnd {
    Cancelled,
    Broken,
}

/// Write everything to a non-blocking `fd`, polling while it's full and giving up when `live()`
/// turns false.
fn write_all(fd: RawFd, mut data: &[u8], live: impl Fn() -> bool) -> Result<(), WriteEnd> {
    while !data.is_empty() {
        let n = unsafe { libc::write(fd, data.as_ptr().cast(), data.len()) };
        if n > 0 {
            data = &data[n as usize..];
            continue;
        }
        let e = io::Error::last_os_error();
        match e.raw_os_error() {
            Some(libc::EAGAIN) | Some(libc::EINTR) => {
                if !live() {
                    return Err(WriteEnd::Cancelled);
                }
                let mut pfd = libc::pollfd {
                    fd,
                    events: libc::POLLOUT,
                    revents: 0,
                };
                unsafe {
                    libc::poll(&mut pfd, 1, 200);
                }
            }
            _ => return Err(WriteEnd::Broken),
        }
    }
    Ok(())
}

/// `remote-exec jobs`: the ids of the keepers alive in this container, one per line.
pub fn list() -> i32 {
    let Ok(dir) = fs::read_dir(run_dir()) else { return 0 };
    for entry in dir.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(id) = name.strip_suffix(".ctl") {
            // Connecting would supersede the host's connection: a job is one whose command started
            // and whose keeper is still running. One killed outright leaves its files behind, and
            // mustn't hold the sandbox's snapshots and egress forever.
            if job_dir(id).join("pid").exists() && keeper_alive(id) {
                println!("{id}");
            }
        }
    }
    0
}

pub fn gone(message: impl Into<String>) -> Error {
    Error::new("gone", message)
}
