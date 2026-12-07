// Public surface of @cloudflare/computer/backends/container.
//
// The container backend pairs a Workspace with a computerd daemon
// running inside a Cloudflare Container. computerd owns its own
// SQLite-backed VFS; the package syncs the two stores across a
// capnweb WebSocket.
//
// This backend serves containers the durable object schedules, which
// a defineContainer() in cloudflare.config.ts selects with
// `schedulingPolicy: "durable-object"` and an `images` map. Under
// that policy the object owns the container lifecycle, so every
// start() has to name the image and may name an instance size; the
// container itself takes no `instanceType` or `maxInstances`.
//
// A container the platform schedules is a different deployment shape
// and is served by LegacyContainerBackend from
// @cloudflare/computer/backends/container-legacy.
//
// Imported via:
//
//   import {
//     ContainerBackend,
//     withWorkspaceContainer,
//   } from "@cloudflare/computer/backends/container";
//
// Status: experimental. This entry point may change in any release
// and is not yet suitable for production use.

export type { WorkspaceEgressPolicy } from "../../runtime/egress";
export {
  ContainerBackend,
  type ContainerBackendOptions,
  type ContainerHostHolder,
} from "./container-backend";
export {
  type ContainerRuntimeInfo,
  type IWorkspaceContainerAPI,
  WorkspaceContainerAPI,
  type WorkspaceRef,
  withWorkspaceContainer,
} from "./container-host";
export type { ContainerInstanceSize, ContainerLaunchSpec } from "./container-launch-record";
