import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export * from "./daemon/index.js";
export * from "./ipc/index.js";

export default function steermateExtension(_pi: ExtensionAPI): void {}
