import {
  CLOUDFLARE_API_BASE,
  CloudflareApiError,
  createCloudflareRequester,
  type CloudflareApiClientOptions,
  type CloudflareApiMessage,
  type CloudflareRequester,
} from './cfFetch.js'
import { KEPT_BINDING_TYPES, type Projection, type VersionMetadata } from './types.js'

export { CLOUDFLARE_API_BASE, CloudflareApiError, type CloudflareApiMessage }

interface RawBinding {
  name: string
  type: string
}

export interface WorkerVersion {
  id: string
  number?: number
  metadata?: { created_on?: string; source?: string; author_email?: string }
  annotations?: Record<string, string>
}

export interface WorkerDeployment {
  id: string
  created_on?: string
  source?: string
  strategy: 'percentage'
  versions: Array<{ percentage: number; version_id: string }>
  annotations?: Record<string, string>
}

export type CloudflareWorkersApiOptions = CloudflareApiClientOptions

export const MODULE_CONTENT_TYPE = 'application/javascript+module'

export class CloudflareWorkersApi {
  readonly #request: CloudflareRequester

  constructor(opts: CloudflareWorkersApiOptions) {
    this.#request = createCloudflareRequester(opts)
  }

  async uploadVersion(opts: {
    scriptName: string
    projection: Projection
    message?: string
    signal?: AbortSignal
  }): Promise<{ versionId: string }> {
    const { projection } = opts
    const metadata: VersionMetadata =
      opts.message === undefined
        ? projection.metadata
        : {
            ...projection.metadata,
            annotations: { ...projection.metadata.annotations, 'workers/message': opts.message },
          }

    const form = new FormData()
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json')
    for (const [name, code] of Object.entries(projection.modules)) {
      form.append(name, new Blob([code], { type: MODULE_CONTENT_TYPE }), name)
    }

    const result = await this.#request<{ id: string }>(
      'POST',
      `/workers/scripts/${encodeURIComponent(opts.scriptName)}/versions`,
      { body: form, ...(opts.signal ? { signal: opts.signal } : {}) },
    )
    return { versionId: result.id }
  }

  /**
   * 某个版本（不传 versionId 则取当前生效的脚本设置）上带着哪些 secret 名字。
   * 只回名字，值本来也读不到。
   */
  async listSecretNames(opts: { scriptName: string; versionId?: string; signal?: AbortSignal }): Promise<string[]> {
    const name = encodeURIComponent(opts.scriptName)
    const path = opts.versionId
      ? `/workers/scripts/${name}/versions/${encodeURIComponent(opts.versionId)}`
      : `/workers/scripts/${name}/settings`
    const result = await this.#request<{ resources?: { bindings?: RawBinding[] }; bindings?: RawBinding[] }>(
      'GET',
      path,
      opts.signal ? { signal: opts.signal } : undefined,
    )
    const bindings = result.resources?.bindings ?? result.bindings ?? []
    const kept = new Set<string>(KEPT_BINDING_TYPES)
    return bindings.filter((b) => kept.has(b.type)).map((b) => b.name)
  }

  async deployVersion(opts: {
    scriptName: string
    versionId: string
    message?: string
    signal?: AbortSignal
  }): Promise<{ deploymentId: string }> {
    const body: Record<string, unknown> = {
      strategy: 'percentage',
      versions: [{ percentage: 100, version_id: opts.versionId }],
    }
    if (opts.message !== undefined) body['annotations'] = { 'workers/message': opts.message }
    const result = await this.#request<{ id: string }>(
      'POST',
      `/workers/scripts/${encodeURIComponent(opts.scriptName)}/deployments`,
      { json: body, ...(opts.signal ? { signal: opts.signal } : {}) },
    )
    return { deploymentId: result.id }
  }

  async listVersions(scriptName: string, opts?: { signal?: AbortSignal }): Promise<WorkerVersion[]> {
    const result = await this.#request<{ items?: WorkerVersion[] } | WorkerVersion[]>(
      'GET',
      `/workers/scripts/${encodeURIComponent(scriptName)}/versions`,
      opts?.signal ? { signal: opts.signal } : undefined,
    )
    return Array.isArray(result) ? result : (result.items ?? [])
  }

  async listDeployments(scriptName: string, opts?: { signal?: AbortSignal }): Promise<WorkerDeployment[]> {
    const result = await this.#request<{ deployments?: WorkerDeployment[] } | WorkerDeployment[]>(
      'GET',
      `/workers/scripts/${encodeURIComponent(scriptName)}/deployments`,
      opts?.signal ? { signal: opts.signal } : undefined,
    )
    return Array.isArray(result) ? result : (result.deployments ?? [])
  }

  async getWorkersSubdomain(opts?: { signal?: AbortSignal }): Promise<string> {
    const result = await this.#request<{ subdomain: string }>(
      'GET',
      '/workers/subdomain',
      opts?.signal ? { signal: opts.signal } : undefined,
    )
    return result.subdomain
  }

  /** 版本预览地址：`<versionId 前 8 位>-<scriptName>.<subdomain>.workers.dev` */
  previewUrl(opts: { scriptName: string; versionId: string; subdomain: string }): string {
    return `https://${opts.versionId.slice(0, 8)}-${opts.scriptName}.${opts.subdomain}.workers.dev`
  }
}
