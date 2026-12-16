// Public surface of @cloudflare/computer.
//
// The package runs inside a Cloudflare Worker / Durable
// Object. It picks a backend, holds a SyncRPC connection to
// computerd, and exposes a file-shaped wrapper.
//
// Backends ship under sub-path entries so the large built
// dependencies they carry (a bundled just-bash for the worker
// backend, etc.) can be tree-shaken when a consumer only uses
// one of them:
//
//   import { ContainerBackend }   from "@cloudflare/computer/backends/container";
//   import { WorkerShellBackend } from "@cloudflare/computer/backends/worker-shell";
//
// TestBackend stays on the main entry because it's a thin
// test-only fake with no payload.
//
// Status: stable, except Workspace.push() and Workspace.pull(),
// which drive the experimental sync with computerd. The package
// README's status table is the canonical list.

export type { SyncProgress } from "@cloudflare/computer-rpc/driver";
export type {
  ApplyResult,
  DurableObjectStorageLike,
  SkippedEntry,
  SQLiteWorkspaceProviderOptions,
} from "@cloudflare/dofs";
export { SQLiteWorkspaceProvider } from "@cloudflare/dofs";
// For mounts that report errors the filesystem passes through, such as
// ENOTDIR from a passthrough mount's readdir of a file.
export type { WorkspaceErrorCode, WorkspaceFsError } from "@cloudflare/dofs";
export { createWorkspaceError, isWorkspaceError, PASSTHROUGH_WALK_LIMIT } from "@cloudflare/dofs";
export type { BackendHandle, WorkspaceBackend } from "./backend";
export { TestBackend, type TestBackendOptions } from "./backends/test";
export {
  getWorkspace,
  type LazyWorkspaceClient,
  type RuntimeExecOptions,
  type RuntimeGetOptions,
  type RuntimeKillOptions,
  type WorkspaceClient,
  type WorkspaceHandle,
  type WorkspaceRuntimeClient,
  type WorkspaceSource,
} from "./client";
export { decodeExecEvents, encodeExecEvents } from "./exec-wire";
export { R2Bucket, type R2BucketBinding, type R2BucketOptions } from "./mounts/providers/r2";
export {
  WorkerBundle,
  type WorkerBundleEntry,
  type WorkerBundleFile,
  type WorkerBundleOptions,
  type WorkerBundleSource,
  type WorkerBundleTree,
} from "./mounts/providers/worker-bundle";
export type {
  EagerMount,
  Mount,
  MountBase,
  MountContext,
  MountFactory,
  MountWriteAPI,
  PassthroughDirent,
  PassthroughMount,
  PassthroughStat,
  PassthroughWriteOptions,
} from "./mounts/types";
export {
  createSyncLogger,
  DEFAULT_CPU_LIMIT_MS,
  type SyncBlockTelemetry,
  type SyncLogger,
  type SyncLoggerOptions,
  type SyncOperationTelemetry,
  syncBlockLog,
  syncOperationLog,
  type TelemetryRecord,
} from "./observe/sync-telemetry";
export {
  noopObserver,
  type WorkspaceAttributes,
  type WorkspaceAttributeValue,
  type WorkspaceObserver,
  type WorkspaceSpan,
} from "./observe";
export {
  ArtifactsCLITarget,
  WorkspaceProxy,
  type WorkspaceProxyProps,
  WorkspaceServiceProxy,
  type WorkspaceServiceProxyProps,
} from "./proxy";
export type {
  CodemodeEgressGateway,
  CodemodeEgressPolicy,
  WorkspaceEgressPolicy,
} from "./runtime/egress";
export type { WorkspaceOutputOptions } from "./runtime/output-files";
export type { TruncatedOutput } from "./runtime/output-spool";
export type { WorkspaceBackendInfo } from "./runtime/runtime";
export type {
  ModuleExecutionEnvelope,
  ModuleExecutionInput,
  WorkspaceExecutionMetadata,
  WorkspaceModule,
  WorkspaceModuleBackend,
  WorkspaceModuleBackendHandle,
  WorkspaceModuleBackendHost,
  WorkspaceModuleCallContext,
  WorkspaceModuleExecution,
  WorkspaceModuleFactory,
  WorkspaceModuleFunction,
  WorkspaceModuleFunctions,
  WorkspaceModuleHost,
  WorkspaceRegisteredBackend,
  WorkspaceRuntimeAccess,
  WorkspaceRuntimeDisposeOptions,
  WorkspaceRuntimeEvent,
  WorkspaceRuntimeExecExit,
  WorkspaceRuntimeExecHandle,
  WorkspaceRuntimeExecOptions,
  WorkspaceRuntimeGetOptions,
  WorkspaceRuntimeInterruptPolicy,
  WorkspaceRuntimeKillOptions,
  WorkspaceRuntimeLoader,
  WorkspaceRuntimeOutputOptions,
  WorkspaceRuntimePendingCall,
  WorkspaceRuntimeDetachOptions,
  WorkspaceRuntimePausedExec,
  WorkspaceRuntimeResumedExec,
  WorkspaceRuntimeResult,
  WorkspaceRuntimeStatus,
  WorkspaceRuntimeTruncation,
  WorkspaceRuntimeValue,
  WorkspaceSourceModule,
} from "./runtime/types";
export { unsafeToRepeat } from "./runtime/replay-safety";
export {
  codemodeError,
  type CodemodeErrorClass,
  type CodemodeErrorOptions,
  type CodemodeErrorProps,
} from "./runtime/codemode-error";
export {
  callable,
  createCodemodeModule,
  fallback,
  field,
  iterable,
  promised,
  readable,
  writable,
  type CodemodeContextScopeEnd,
  type CodemodeCallableMember,
  type CodemodeFallback,
  type CodemodeIterableMember,
  type CodemodeIterable,
  type CodemodeMember,
  type CodemodeMemberInfo,
  type CodemodeMemberKind,
  type CodemodeModule,
  type CodemodeModuleBuilder,
  type CodemodeModuleExports,
  type CodemodeModuleOptions,
  type CodemodeObjectConstructor,
  type CodemodeObjectMethods,
  type CodemodeScopedContextOptions,
  type WorkspaceModuleScope,
  type WorkspaceModuleScopeEnd,
} from "./runtime/codemode-module";
export { decodeRuntimeEvents, encodeRuntimeEvent } from "./runtime/wire";
export { type RawShellValue, type ShellValue, sh, shellQuote } from "./sh";
export type { ExecEncoding, ExecSyncResult, KillSignal } from "./shell";
export {
  WorkspaceAssetsStub,
  WorkspaceFilesystemStub,
  WorkspaceGitStub,
  WorkspaceRuntimeExecHandleStub,
  WorkspaceRuntimeStub,
  WorkspaceStub,
} from "./stub";
export {
  type WithWorkspaceCtor,
  type WorkspaceLocalHost,
  type WorkspaceStubHost,
  withWorkspace,
} from "./with-workspace";
export { WorkspaceFileStore } from "./tools/common/fs/store";
export type { FileStat, FileStore, MutableFileStore } from "./tools/common/fs/types";
export { Workspace, type WorkspaceGitFactory, type WorkspaceOptions } from "./workspace";
export { WORKSPACE_ROOT } from "./workspace-root";
