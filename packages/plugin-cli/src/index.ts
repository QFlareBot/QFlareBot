export { buildPlugin, bundledPackages, type BuildPluginOptions, type BuildPluginResult } from './build.js'
export {
  CliCommandError,
  detectLocalGitSource,
  detectLocalGitSourceWithWarnings,
  parseGitHubRemote,
  QFlareBotClient,
  RemoteApiError,
  type BuildOutcome,
  type HealthzResult,
  type InstallRecord,
  type PluginRouteResponse,
  type QFlareBotClientOptions,
  type WaitForBuildOptions,
  type WaitForBuildResult,
} from './client.js'
export {
  assertValidProfileName,
  deleteCredentialsFile,
  isValidProfileName,
  maskToken,
  normalizeBaseUrl,
  PROFILE_NAME_PATTERN,
  readCredentials,
  removeCredentialProfile,
  resolveCredentialsPath,
  setActiveCredentialProfile,
  upsertCredentialProfile,
  writeCredentials,
  type CredentialProfile,
  type CredentialsFile,
  type RemoveProfileResult,
} from './credentials.js'
export {
  expectedPluginName,
  extractPluginManifest,
  ManifestValidationError,
  type ExtractManifestOptions,
} from './manifest.js'
export { extractSubcommand, hasJsonFlag, REMOTE_COMMANDS, runRemoteCommand, type RemoteRunIO } from './remote.js'
export type { Manifest } from '@qqbot/sdk'
