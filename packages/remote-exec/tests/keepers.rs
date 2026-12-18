//! Finished keepers are reaped wherever the container's PID 1 doesn't reap.
//!
//! A keeper whose parent exits goes to the nearest child subreaper above it, or to PID 1. This test
//! process plays a PID 1 like `sleep infinity`: it's a subreaper and never waits for a child it
//! didn't start, so any keeper that lands on it stays a zombie. Linux only, like remote-exec.
#![cfg(target_os = "linux")]

// The generated code refers to itself as `crate::exec_capnp`.
#[allow(clippy::all, dead_code, unused_parens)]
mod exec_capnp {
    include!(concat!(env!("OUT_DIR"), "/exec_capnp.rs"));
}

use capnp::message::{Builder, ReaderOptions};
use exec_capnp::{request, response};
use std::fs;
use std::io::{BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_remote-exec");

/// A private run and state directory, image environment and sync root for one test.
struct Container {
    dir: PathBuf,
}

impl Container {
    fn new() -> Container {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("remote-exec-keepers-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("root")).unwrap();
        fs::write(dir.join("environ"), "PATH=/usr/local/bin:/usr/bin:/bin\0").unwrap();
        // PID 1's status, next to its environ: an image that runs as root.
        fs::write(dir.join("status"), "Uid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\n").unwrap();
        Container { dir }
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(BIN);
        cmd.args(args)
            .env("REMOTE_EXEC_STATE_DIR", self.dir.join("state"))
            .env("REMOTE_EXEC_RUN_DIR", self.dir.join("run"))
            .env("REMOTE_EXEC_IMAGE_ENV", self.dir.join("environ"));
        cmd
    }

    fn root(&self) -> String {
        self.dir.join("root").to_str().unwrap().to_string()
    }

    fn keeper_pid(&self, id: &str) -> i32 {
        let path = self.dir.join("run").join(format!("{id}.keeper"));
        fs::read_to_string(path).unwrap().trim().parse().unwrap()
    }
}

impl Drop for Container {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// `remote-exec session`, as the platform's exec starts it, with the host's end of its stdio.
struct Session {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl Session {
    fn start(container: &Container, id: &str) -> Session {
        Session::spawn(container.command(&["session", "--id", id]))
    }

    /// `remote-exec session --attach`, as a host that lost its connection to the keeper starts it.
    fn attach(container: &Container, id: &str) -> Session {
        Session::spawn(container.command(&["session", "--id", id, "--attach"]))
    }

    fn spawn(mut cmd: Command) -> Session {
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Session { child, stdin, stdout }
    }

    fn send(&mut self, build: impl FnOnce(request::Builder)) {
        let mut message = Builder::new_default();
        build(message.init_root::<request::Builder>());
        let stdin = self.stdin.as_mut().unwrap();
        capnp::serialize::write_message(&mut *stdin, &message).unwrap();
        stdin.flush().unwrap();
    }

    /// The next response, which must not be an error, passed to `read`.
    fn expect<T>(&mut self, read: impl FnOnce(response::WhichReader) -> T) -> T {
        let message = capnp::serialize::read_message(&mut self.stdout, ReaderOptions::new()).unwrap();
        let root = message.get_root::<response::Reader>().unwrap();
        let which = root.which().unwrap();
        if let response::Which::Error(e) = which {
            let e = e.unwrap();
            panic!(
                "{}: {}",
                e.get_code().unwrap().to_str().unwrap(),
                e.get_message().unwrap().to_str().unwrap()
            );
        }
        read(which)
    }

    fn begin(&mut self, id: &str, root: &str, retention_ms: u32) {
        self.send(|r| {
            let mut b = r.init_begin();
            b.set_id(id);
            b.set_root(root);
            b.set_protocol(exec_capnp::PROTOCOL_VERSION);
            b.set_retention_ms(retention_ms);
        });
        self.expect(|r| assert!(matches!(r, response::Which::Begun(_))));
    }

    fn reattach(&mut self) {
        self.send(|r| r.init_reattach().set_protocol(exec_capnp::PROTOCOL_VERSION));
        self.expect(|r| assert!(matches!(r, response::Which::Reattached(_))));
    }

    /// Prepare `argv` and return the token for `remote-exec run`.
    fn prepare(&mut self, argv: &[&str]) -> String {
        self.send(|r| {
            let prepare = r.init_prepare();
            let mut list = prepare.init_spec().init_argv(argv.len() as u32);
            for (i, arg) in argv.iter().enumerate() {
                list.set(i as u32, *arg);
            }
        });
        self.expect(|r| match r {
            response::Which::Prepared(token) => token.unwrap().iter().map(|b| format!("{b:02x}")).collect(),
            _ => panic!("expected prepared"),
        })
    }

    fn close(&mut self) {
        self.send(|mut r| r.set_close(()));
        self.expect(|r| assert!(matches!(r, response::Which::Closed(()))));
    }

    /// Close the host's end of stdin, as the platform does to every exec of a Durable Object that
    /// was reset.
    fn disconnect(&mut self) {
        self.stdin.take();
    }

    fn wait(mut self) {
        self.stdin.take();
        self.child.wait().unwrap();
    }
}

/// Make this process a subreaper that never waits for anything it didn't start.
fn become_a_pid_1_that_never_reaps() {
    assert_eq!(unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) }, 0);
}

/// Wait until `pid` is gone for good: exited and reaped. A zombie still has `/proc/<pid>`.
fn reaped(pid: i32) -> bool {
    let path = format!("/proc/{pid}");
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if !Path::new(&path).exists() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

fn state(pid: i32) -> String {
    fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|s| {
            s.rfind(')')
                .map(|i| s[i + 1..].split_whitespace().next().unwrap_or("").to_string())
        })
        .unwrap_or_else(|| "gone".into())
}

#[test]
fn many_kept_sessions_leave_no_zombies() {
    become_a_pid_1_that_never_reaps();
    let container = Container::new();
    let mut keepers = Vec::new();
    for i in 0..20 {
        let id = format!("many{i}");
        let mut session = Session::start(&container, &id);
        session.begin(&id, &container.root(), 5_000);
        keepers.push(container.keeper_pid(&id));
        session.close();
        session.wait();
    }
    let left: Vec<(i32, String)> = keepers
        .into_iter()
        .filter(|&pid| !reaped(pid))
        .map(|pid| (pid, state(pid)))
        .collect();
    assert_eq!(left, [], "keepers that weren't reaped, and their state");
}

/// Begin a kept session for `sleep 30`, keeping it `retention_ms` once its host is gone, and
/// start the command. Returns the session, the keeper's pid and `remote-exec run`.
fn start_sleeping(container: &Container, id: &str, retention_ms: u32) -> (Session, i32, Child) {
    let mut session = Session::start(container, id);
    session.begin(id, &container.root(), retention_ms);
    let keeper = container.keeper_pid(id);
    let token = session.prepare(&["sleep", "30"]);
    let run = container
        .command(&["run", "--session", id, "--token", &token])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    session.send(|mut r| r.set_await_start(()));
    session.expect(|r| assert!(matches!(r, response::Which::Started(_))));
    (session, keeper, run)
}

#[test]
fn a_keeper_that_outlives_its_host_is_reaped_when_it_ends() {
    become_a_pid_1_that_never_reaps();
    let container = Container::new();
    let (mut session, keeper, mut run) = start_sleeping(&container, "outlives", 300);
    // The host goes away. The keeper keeps the command for 300 ms, nobody reattaches, and it
    // ends the command and exits.
    session.disconnect();
    assert!(reaped(keeper), "the keeper is {}", state(keeper));
    session.wait();
    run.wait().unwrap();
}

#[test]
fn a_reattached_keeper_is_reaped_when_it_ends() {
    become_a_pid_1_that_never_reaps();
    let container = Container::new();
    let id = "reattached";
    let (mut first, keeper, mut run) = start_sleeping(&container, id, 5_000);
    first.disconnect();
    // A new host reattaches through another exec, which isn't the keeper's parent, and closes.
    let mut second = Session::attach(&container, id);
    second.reattach();
    second.close();
    second.wait();
    assert!(reaped(keeper), "the keeper is {}", state(keeper));
    first.wait();
    run.wait().unwrap();
}
