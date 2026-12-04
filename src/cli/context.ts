import { BuildWithAkClient, type BuildWithAkEnvironment } from '../client/client';
import { BuildWithAkAuthError } from '../client/errors';
import type { ClientCredential } from '../client/transport';
import { ProjectStore } from '../project/project-store';
import { OutputWriter } from './output';

export type ClientFactoryConfig = ClientCredential & {
  environment: BuildWithAkEnvironment;
  capabilities?: { targetExtensions?: boolean };
};

/** Environment variable carrying a delegated OAuth access token (never accepted from argv). */
export const ACCESS_TOKEN_ENV = 'AGENTKIT_ACCESS_TOKEN';

const MISSING_CREDENTIAL_MESSAGE =
  'Missing API key. Set AGENTKIT_API_KEY (ck_live_...) or pass --api-key. Generate one from your Customer Dashboard at agentkit.best. ' +
  `A caller holding a delegated build-with-ak OAuth access token can set ${ACCESS_TOKEN_ENV} instead.`;

export type ClientFactory = (config: ClientFactoryConfig) => BuildWithAkClient;

export interface CliContextOptions {
  cwd?: string;
  json?: boolean;
  noColor?: boolean;
  apiKey?: string;
  environment?: BuildWithAkEnvironment;
  clientFactory?: ClientFactory;
  output?: OutputWriter;
}

/**
 * Shared execution context threaded through every CLI command: working
 * directory, output writer, workspace store, and a lazily-constructed API
 * client. `clientFactory` is injectable so command handlers are unit-testable
 * without real network access.
 */
export class CliContext {
  readonly cwd: string;
  readonly out: OutputWriter;
  readonly store: ProjectStore;
  private readonly explicitApiKey?: string;
  private readonly explicitEnv?: BuildWithAkEnvironment;
  private readonly clientFactory: ClientFactory;

  constructor(options: CliContextOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.out = options.output ?? new OutputWriter({ json: options.json, noColor: options.noColor });
    this.store = new ProjectStore(this.cwd);
    this.explicitApiKey = options.apiKey;
    this.explicitEnv = options.environment;
    this.clientFactory = options.clientFactory ?? ((config) => new BuildWithAkClient(config));
  }

  resolveEnvironment(): BuildWithAkEnvironment {
    if (this.explicitEnv) return this.explicitEnv;
    const fromEnv = process.env.AGENTKIT_ENV;
    if (fromEnv === 'staging' || fromEnv === 'production') return fromEnv;
    if (this.store.isInitialized()) {
      return this.store.readDocument().environment;
    }
    return 'production';
  }

  resolveTargetExtensions(): boolean {
    return process.env.AGENTKIT_TARGET_EXTENSIONS === '1';
  }

  /** Customer API key from `--api-key` or `AGENTKIT_API_KEY`; throws an auth error (exit 3) when neither is set. */
  resolveApiKey(): string {
    const key = this.explicitApiKeyOrEnv();
    if (!key) {
      throw new BuildWithAkAuthError(MISSING_CREDENTIAL_MESSAGE);
    }
    return key;
  }

  /**
   * Credential for API calls. An explicit customer API key (`--api-key` or
   * `AGENTKIT_API_KEY`) wins; otherwise a delegated OAuth access token from
   * `AGENTKIT_ACCESS_TOKEN` is sent as a Bearer token. Throws an auth error
   * (exit 3) when neither is available.
   */
  resolveCredential(): ClientCredential {
    const apiKey = this.explicitApiKeyOrEnv();
    if (apiKey) return { apiKey };
    const delegatedAccessToken = process.env[ACCESS_TOKEN_ENV]?.trim();
    if (delegatedAccessToken) return { delegatedAccessToken };
    throw new BuildWithAkAuthError(MISSING_CREDENTIAL_MESSAGE);
  }

  private explicitApiKeyOrEnv(): string | undefined {
    return this.explicitApiKey ?? process.env.AGENTKIT_API_KEY;
  }

  createClient(capabilities?: { targetExtensions?: boolean }): BuildWithAkClient {
    return this.clientFactory({
      ...this.resolveCredential(),
      environment: this.resolveEnvironment(),
      capabilities,
    });
  }
}
