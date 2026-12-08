export const PROTOCOL_NAME = "steermate";

export const PROTOCOL_VERSION_MAJOR = 1;
export const PROTOCOL_VERSION_MINOR = 6;

export interface ProtocolVersion {
  major: number;
  minor: number;
}

export const PROTOCOL_VERSION: Readonly<ProtocolVersion> = {
  major: PROTOCOL_VERSION_MAJOR,
  minor: PROTOCOL_VERSION_MINOR,
};

export function formatProtocolVersion(version: ProtocolVersion): string {
  return `${version.major}.${version.minor}`;
}

export function isCompatibleProtocolVersion(version: ProtocolVersion): boolean {
  return version.major === PROTOCOL_VERSION.major && version.minor <= PROTOCOL_VERSION.minor;
}

export function isSupportedProtocolVersion(version: ProtocolVersion): boolean {
  return isCompatibleProtocolVersion(version);
}
