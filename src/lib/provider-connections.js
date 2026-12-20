import crypto from 'node:crypto';

import {
  exchangeInstagramLongLivedToken,
  exchangeInstagramOAuthCode,
  refreshInstagramAccessToken,
} from './instagram-api.js';
import { getProviderConfig } from './tenant-config.js';

export const PROVIDER_DEFINITIONS = [
  {
    providerKey: 'square',
    providerKind: 'payment',
    displayName: 'Square',
    requiredFor: ['payments', 'catalog', 'inventory', 'refunds'],
  },
  {
    providerKey: 'email',
    providerKind: 'messaging',
    displayName: 'Email',
    requiredFor: ['customer_notifications'],
  },
  {
    providerKey: 'slack',
    providerKind: 'messaging',
    displayName: 'Slack',
    requiredFor: ['admin_notifications'],
  },
  {
    providerKey: 'instagram',
    providerKind: 'social',
    displayName: 'Instagram',
    requiredFor: ['public_feed'],
  },
  {
    providerKey: 'xero',
    providerKind: 'accounting',
    displayName: 'Xero',
    requiredFor: ['per_booking_invoices', 'p_and_l_reporting'],
  },
  {
    providerKey: 'quickbooks',
    providerKind: 'accounting',
    displayName: 'QuickBooks',
    requiredFor: ['per_booking_invoices', 'p_and_l_reporting'],
  },
  {
    providerKey: 'openai',
    providerKind: 'ai',
    displayName: 'OpenAI',
    requiredFor: ['command_center_chat', 'file_analysis', 'mcp_tools'],
  },
];

const DEFAULT_SQUARE_OAUTH_SCOPES = [
  'MERCHANT_PROFILE_READ',
  'PAYMENTS_READ',
  'PAYMENTS_WRITE',
  'ORDERS_READ',
  'ORDERS_WRITE',
  'ITEMS_READ',
  'ITEMS_WRITE',
  'INVENTORY_READ',
  'INVENTORY_WRITE',
];
const SQUARE_OAUTH_API_VERSION = '2026-01-22';
const DEFAULT_INSTAGRAM_OAUTH_SCOPES = [
  'instagram_business_basic',
];
const DEFAULT_INSTAGRAM_GRAPH_VERSION = 'v24.0';

export function createProviderConnectionService({
  store = null,
  tenantConfig = null,
  platformProviderConfigs = [],
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
} = {}) {
  return {
    async listStatuses(input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: resolvedTenantConfig?.tenantId,
        locationId: resolvedTenantConfig?.locationId,
        ...input,
      });
      const records = await listConnectionRecords({ store, tenantConfig: resolvedTenantConfig, scope });
      return PROVIDER_DEFINITIONS.map(definition => {
        const connection = records.find(record => record.providerKey === definition.providerKey)
          ?? connectionFromTenantProviderConfig({
            tenantConfig: resolvedTenantConfig,
            providerKey: definition.providerKey,
            providerKind: definition.providerKind,
            scope,
            now,
          });
        return toProviderStatus(connection, definition);
      });
    },

    async getProviderConfig(providerKey, input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: resolvedTenantConfig?.tenantId,
        locationId: resolvedTenantConfig?.locationId,
        ...input,
      });
      const definition = getProviderDefinition(providerKey);
      const record = await getConnectionRecord({ store, tenantConfig: resolvedTenantConfig, providerKey, scope, now });
      return providerRuntimeConfig(record, definition, env);
    },

    async getOpenAiStatus(input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: resolvedTenantConfig?.tenantId,
        locationId: resolvedTenantConfig?.locationId,
        ...input,
      });
      const definition = getProviderDefinition('openai');
      const record = await getConnectionRecord({
        store,
        tenantConfig: resolvedTenantConfig,
        providerKey: 'openai',
        scope,
        now,
      });
      return openAiStatus(record, definition, env);
    },

    async upsertOpenAiConnection(input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: resolvedTenantConfig?.tenantId,
        locationId: resolvedTenantConfig?.locationId,
        ...input,
      });
      const definition = getProviderDefinition('openai');
      const existing = await getConnectionRecord({
        store,
        tenantConfig: resolvedTenantConfig,
        providerKey: 'openai',
        scope,
        now,
      });
      const apiKey = String(input.apiKey || '').trim();
      if (apiKey && !isLikelyOpenAiApiKey(apiKey)) {
        throw providerError('OPENAI_KEY_INVALID', 'That does not look like an OpenAI API key. It should begin with sk-.', 400);
      }
      const model = normalizeOpenAiModel(input.model || existing?.publicConfig?.model || env.OPENAI_MODEL);
      const reasoningEffort = normalizeOpenAiReasoning(input.reasoningEffort || existing?.publicConfig?.reasoningEffort || env.OPENAI_REASONING_EFFORT);
      const existingCiphertext = existing?.encryptedCredentials?.apiKeyCiphertext || '';
      const apiKeyCiphertext = apiKey ? encryptProviderSecret(apiKey, env) : existingCiphertext;
      const keyEnding = apiKey ? apiKey.slice(-4) : existing?.publicConfig?.keyEnding;
      const connection = await upsertConnection({
        store,
        tenantConfig: resolvedTenantConfig,
        connection: {
          ...existing,
          tenantId: scope.tenantId,
          locationId: scope.locationId,
          providerKey: 'openai',
          providerKind: 'ai',
          status: apiKeyCiphertext || validEnvOpenAiKey(env) ? 'connected' : 'not_connected',
          publicConfig: pickDefined({ model, reasoningEffort, keyEnding }),
          encryptedCredentials: pickDefined({ apiKeyCiphertext }),
          errorMessage: null,
          updatedBy: input.actor?.id ?? null,
        },
        now,
      });
      return openAiStatus(connection, definition, env);
    },

    async removeOpenAiConnection(input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: resolvedTenantConfig?.tenantId,
        locationId: resolvedTenantConfig?.locationId,
        ...input,
      });
      const definition = getProviderDefinition('openai');
      const existing = await getConnectionRecord({
        store,
        tenantConfig: resolvedTenantConfig,
        providerKey: 'openai',
        scope,
        now,
      });
      const connection = await upsertConnection({
        store,
        tenantConfig: resolvedTenantConfig,
        connection: {
          ...existing,
          tenantId: scope.tenantId,
          locationId: scope.locationId,
          providerKey: 'openai',
          providerKind: 'ai',
          status: validEnvOpenAiKey(env) ? 'connected' : 'not_connected',
          publicConfig: pickDefined({
            model: normalizeOpenAiModel(existing?.publicConfig?.model || env.OPENAI_MODEL),
            reasoningEffort: normalizeOpenAiReasoning(existing?.publicConfig?.reasoningEffort || env.OPENAI_REASONING_EFFORT),
          }),
          encryptedCredentials: {},
          errorMessage: null,
          updatedBy: input.actor?.id ?? null,
        },
        now,
      });
      return openAiStatus(connection, definition, env);
    },

    async testOpenAiConnection(input = {}) {
      const config = await this.getProviderConfig('openai', input);
      const apiKey = config.apiKey || validEnvOpenAiKey(env);
      if (!apiKey) throw providerError('OPENAI_NOT_CONNECTED', 'Add an OpenAI API key first.', 409);
      const model = normalizeOpenAiModel(config.model || env.OPENAI_MODEL);
      const baseUrl = String(env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
      const response = await fetchImpl(`${baseUrl}/models/${encodeURIComponent(model)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw providerError(
          'OPENAI_CONNECTION_FAILED',
          data.error?.message || 'OpenAI could not verify this key and model.',
          response.status === 401 ? 400 : 502,
        );
      }
      return { connected: true, model: data.id || model, checkedAt: now().toISOString() };
    },

    async upsertInstagramConnection(input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: resolvedTenantConfig?.tenantId,
        locationId: resolvedTenantConfig?.locationId,
        ...input,
      });
      const existing = await getConnectionRecord({
        store,
        tenantConfig: resolvedTenantConfig,
        providerKey: 'instagram',
        scope,
        now,
      });
      const platformConfig = await getInstagramOAuthPlatformConfig({
        store,
        platformProviderConfigs,
      });
      const accessToken = String(input.accessToken || existing?.encryptedCredentials?.accessToken || '').trim();
      let instagramUserId = String(input.instagramUserId || input.externalAccountId || existing?.externalAccountId || '').trim();
      let tokenProfile = null;
      if (accessToken) {
        tokenProfile = await fetchInstagramTokenProfile({
          accessToken,
          apiBaseUrl: platformConfig.apiBaseUrl,
          fetchImpl,
        });
        instagramUserId = instagramUserId || String(tokenProfile.id || '').trim();
      }
      const tokenExpiresAt = normalizeIsoDate(input.tokenExpiresAt || input.expiresAt || existing?.publicConfig?.tokenExpiresAt);
      const handle = input.handle || tokenProfile?.username || existing?.publicConfig?.handle;
      const profileUrl = input.profileUrl ?? existing?.publicConfig?.profileUrl;
      const fullyConfigured = Boolean(accessToken && instagramUserId);
      const connection = await upsertConnection({
        store,
        tenantConfig: resolvedTenantConfig,
        connection: {
          ...existing,
          tenantId: scope.tenantId,
          locationId: scope.locationId,
          providerKey: 'instagram',
          providerKind: 'social',
          status: fullyConfigured ? 'connected' : 'not_connected',
          publicConfig: pickDefined({
            ...(existing?.publicConfig ?? {}),
            handle,
            profileUrl,
            feedSource: fullyConfigured ? 'Instagram Graph API' : '',
            feedLimit: input.feedLimit ?? existing?.publicConfig?.feedLimit,
            apiVersion: input.apiVersion ?? existing?.publicConfig?.apiVersion,
            tokenExpiresAt,
          }),
          encryptedCredentials: pickDefined({
            ...(existing?.encryptedCredentials ?? {}),
            accessToken,
          }),
          externalAccountId: instagramUserId || null,
          lastSyncAt: existing?.lastSyncAt ?? null,
          errorMessage: fullyConfigured ? null : 'Instagram API feed is missing an access token or user ID.',
          updatedBy: input.actor?.id ?? null,
        },
        now,
      });
      return toProviderStatus(connection, getProviderDefinition('instagram'));
    },

    async refreshInstagramConnection(input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: resolvedTenantConfig?.tenantId,
        locationId: resolvedTenantConfig?.locationId,
        ...input,
      });
      const definition = getProviderDefinition('instagram');
      const existing = await getConnectionRecord({
        store,
        tenantConfig: resolvedTenantConfig,
        providerKey: 'instagram',
        scope,
        now,
      });
      const config = providerRuntimeConfig(existing, definition);
      if (!config.accessToken) {
        throw providerError('INSTAGRAM_TOKEN_MISSING', 'Instagram access token is not stored yet. Connect Instagram or paste a long-lived token and save it before refreshing.', 400);
      }

      const tokenExpiresAt = normalizeIsoDate(config.tokenExpiresAt);
      const shouldRefresh = input.force === true || shouldRefreshToken(tokenExpiresAt, now(), Number(input.refreshWithinDays ?? 21));
      if (!shouldRefresh) {
        return {
          mode: 'skipped',
          reason: 'not_due',
          connection: toProviderStatus(existing, definition),
        };
      }

      try {
        const refreshed = await refreshInstagramAccessToken({
          config,
          fetchImpl,
          now,
        });
        const refreshedAt = refreshed.refreshedAt || now().toISOString();
        const connection = await upsertConnection({
          store,
          tenantConfig: resolvedTenantConfig,
          connection: {
            ...existing,
            tenantId: scope.tenantId,
            locationId: scope.locationId,
            providerKey: 'instagram',
            providerKind: 'social',
            status: 'connected',
            publicConfig: pickDefined({
              ...(existing?.publicConfig ?? {}),
              feedSource: 'Instagram Graph API',
              tokenType: refreshed.tokenType,
              tokenExpiresAt: refreshed.expiresAt,
            }),
            encryptedCredentials: pickDefined({
              ...(existing?.encryptedCredentials ?? {}),
              accessToken: refreshed.accessToken,
            }),
            externalAccountId: existing?.externalAccountId ?? config.instagramUserId ?? config.externalAccountId ?? null,
            lastSyncAt: refreshedAt,
            errorMessage: null,
            updatedBy: input.actor?.id ?? 'instagram-refresh',
          },
          now,
        });
        return {
          mode: 'refreshed',
          refreshed: {
            tokenType: refreshed.tokenType,
            expiresIn: refreshed.expiresIn,
            expiresAt: refreshed.expiresAt,
            refreshedAt: refreshed.refreshedAt,
          },
          connection: toProviderStatus(connection, definition),
        };
      } catch (error) {
        const connection = await upsertConnection({
          store,
          tenantConfig: resolvedTenantConfig,
          connection: {
            ...existing,
            tenantId: scope.tenantId,
            locationId: scope.locationId,
            providerKey: 'instagram',
            providerKind: 'social',
            status: 'error',
            errorMessage: error.message,
            updatedBy: input.actor?.id ?? 'instagram-refresh',
          },
          now,
        });
        return {
          mode: 'error',
          errorMessage: error.message,
          connection: toProviderStatus(connection, definition),
        };
      }
    },

    async startInstagramOAuth(input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: resolvedTenantConfig?.tenantId,
        locationId: resolvedTenantConfig?.locationId,
        ...input,
      });
      const existing = await getConnectionRecord({
        store,
        tenantConfig: resolvedTenantConfig,
        providerKey: 'instagram',
        scope,
        now,
      });
      const platformConfig = await getInstagramOAuthPlatformConfig({
        store,
        platformProviderConfigs,
      });
      const scopes = normalizeScopes(input.scopes || platformConfig.scopes || DEFAULT_INSTAGRAM_OAUTH_SCOPES);

      if (!platformConfig.configured) {
        const connection = await upsertConnection({
          store,
          tenantConfig: resolvedTenantConfig,
          connection: {
            ...existing,
            tenantId: scope.tenantId,
            locationId: scope.locationId,
            providerKey: 'instagram',
            providerKind: 'social',
            status: 'not_connected',
            publicConfig: {
              ...(existing?.publicConfig ?? {}),
              handle: resolvedTenantConfig?.business?.instagramHandle || existing?.publicConfig?.handle || '',
              profileUrl: resolvedTenantConfig?.business?.instagramUrl || existing?.publicConfig?.profileUrl || '',
              oauth: {
                configured: false,
                missing: platformConfig.missing,
                requestedScopes: scopes,
              },
            },
            scopes,
            errorMessage: 'Instagram OAuth app credentials are not configured.',
            updatedBy: input.actor?.id ?? null,
          },
          now,
        });
        return {
          mode: 'placeholder',
          authorizationUrl: null,
          message: 'Instagram OAuth app credentials are not configured yet.',
          missing: platformConfig.missing,
          connection: toProviderStatus(connection, getProviderDefinition('instagram')),
        };
      }

      const oauthState = crypto.randomBytes(24).toString('base64url');
      const redirectUri = preferredOAuthRedirectUri({
        inputRedirectUri: input.redirectUri,
        platformRedirectUri: platformConfig.redirectUri,
      });
      const authorizationUrl = buildInstagramAuthorizationUrl({
        platformConfig,
        scopes,
        state: oauthState,
        redirectUri,
      });
      const connection = await upsertConnection({
        store,
        tenantConfig: resolvedTenantConfig,
        connection: {
          ...existing,
          tenantId: scope.tenantId,
          locationId: scope.locationId,
          providerKey: 'instagram',
          providerKind: 'social',
          status: 'connecting',
          publicConfig: {
            ...(existing?.publicConfig ?? {}),
            handle: resolvedTenantConfig?.business?.instagramHandle || existing?.publicConfig?.handle || '',
            profileUrl: resolvedTenantConfig?.business?.instagramUrl || existing?.publicConfig?.profileUrl || '',
            feedLimit: existing?.publicConfig?.feedLimit || platformConfig.feedLimit || 6,
            apiVersion: platformConfig.apiVersion,
            apiBaseUrl: platformConfig.apiBaseUrl,
            oauth: {
              configured: true,
              state: oauthState,
              requestedScopes: scopes,
              redirectUri,
              startedAt: now().toISOString(),
            },
          },
          scopes,
          encryptedCredentials: {},
          externalAccountId: null,
          externalLocationId: null,
          errorMessage: null,
          updatedBy: input.actor?.id ?? null,
        },
        now,
      });

      return {
        mode: 'oauth',
        authorizationUrl,
        state: oauthState,
        redirectUri,
        connection: toProviderStatus(connection, getProviderDefinition('instagram')),
      };
    },

    async completeInstagramOAuth(input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: input.tenantId || resolvedTenantConfig?.tenantId,
        locationId: input.locationId || resolvedTenantConfig?.locationId,
      });
      const definition = getProviderDefinition('instagram');
      const existing = await getConnectionRecord({
        store,
        tenantConfig: resolvedTenantConfig,
        providerKey: 'instagram',
        scope,
        now,
      });
      const platformConfig = await getInstagramOAuthPlatformConfig({
        store,
        platformProviderConfigs,
      });

      if (input.error) {
        const connection = await upsertConnection({
          store,
          tenantConfig: resolvedTenantConfig,
          connection: {
            ...existing,
            tenantId: scope.tenantId,
            locationId: scope.locationId,
            providerKey: 'instagram',
            providerKind: 'social',
            status: 'error',
            errorMessage: input.errorDescription || input.error,
            updatedBy: input.actor?.id ?? null,
          },
          now,
        });
        return { mode: 'error', connection: toProviderStatus(connection, definition) };
      }

      const expectedState = existing?.publicConfig?.oauth?.state;
      if (expectedState && input.state !== expectedState) {
        throw providerError('PROVIDER_OAUTH_STATE_MISMATCH', 'Instagram OAuth state did not match the pending connection.', 400);
      }
      if (!input.code) {
        throw providerError('PROVIDER_OAUTH_CODE_REQUIRED', 'Instagram authorization code is required.', 400);
      }
      if (!platformConfig.configured) {
        const connection = await upsertConnection({
          store,
          tenantConfig: resolvedTenantConfig,
          connection: {
            ...existing,
            tenantId: scope.tenantId,
            locationId: scope.locationId,
            providerKey: 'instagram',
            providerKind: 'social',
            status: 'error',
            publicConfig: {
              ...(existing?.publicConfig ?? {}),
              oauth: {
                ...(existing?.publicConfig?.oauth ?? {}),
                configured: false,
                missing: platformConfig.missing,
              },
            },
            errorMessage: 'Instagram OAuth app credentials are not configured.',
            updatedBy: input.actor?.id ?? null,
          },
          now,
        });
        return {
          mode: 'placeholder',
          message: 'Instagram OAuth callback was received, but app credentials are not configured.',
          missing: platformConfig.missing,
          connection: toProviderStatus(connection, definition),
        };
      }

      const redirectUri = preferredOAuthRedirectUri({
        inputRedirectUri: input.redirectUri,
        platformRedirectUri: platformConfig.redirectUri,
        pendingRedirectUri: existing?.publicConfig?.oauth?.redirectUri,
      });
      const shortLived = await exchangeInstagramOAuthCode({
        code: input.code,
        redirectUri,
        clientId: platformConfig.applicationId,
        clientSecret: platformConfig.clientSecret,
        fetchImpl,
      });
      const longLived = await exchangeInstagramLongLivedToken({
        accessToken: shortLived.accessToken,
        clientSecret: platformConfig.clientSecret,
        fetchImpl,
        now,
      });
      const connection = await upsertConnection({
        store,
        tenantConfig: resolvedTenantConfig,
        connection: {
          ...existing,
          tenantId: scope.tenantId,
          locationId: scope.locationId,
          providerKey: 'instagram',
          providerKind: 'social',
          status: 'connected',
          publicConfig: {
            ...(existing?.publicConfig ?? {}),
            handle: resolvedTenantConfig?.business?.instagramHandle || existing?.publicConfig?.handle || '',
            profileUrl: resolvedTenantConfig?.business?.instagramUrl || existing?.publicConfig?.profileUrl || '',
            feedSource: 'Instagram Graph API',
            feedLimit: existing?.publicConfig?.feedLimit || platformConfig.feedLimit || 6,
            apiVersion: platformConfig.apiVersion,
            apiBaseUrl: platformConfig.apiBaseUrl,
            tokenType: longLived.tokenType,
            tokenExpiresAt: longLived.expiresAt,
            oauth: {
              configured: true,
              connectedAt: now().toISOString(),
              requestedScopes: existing?.scopes?.length ? existing.scopes : DEFAULT_INSTAGRAM_OAUTH_SCOPES,
            },
          },
          encryptedCredentials: {
            accessToken: longLived.accessToken,
          },
          scopes: existing?.scopes?.length ? existing.scopes : DEFAULT_INSTAGRAM_OAUTH_SCOPES,
          externalAccountId: shortLived.userId,
          lastSyncAt: longLived.refreshedAt || now().toISOString(),
          errorMessage: null,
          updatedBy: input.actor?.id ?? null,
        },
        now,
      });

      return {
        mode: 'oauth',
        connection: toProviderStatus(connection, definition),
      };
    },

    async startSquareOAuth(input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: resolvedTenantConfig?.tenantId,
        locationId: resolvedTenantConfig?.locationId,
        ...input,
      });
      const existing = await getConnectionRecord({
        store,
        tenantConfig: resolvedTenantConfig,
        providerKey: 'square',
        scope,
        now,
      });
      const platformConfig = await getSquareOAuthPlatformConfig({
        store,
        platformProviderConfigs,
        environment: input.environment || existing?.publicConfig?.environment,
      });
      const scopes = normalizeScopes(input.scopes || platformConfig.scopes || DEFAULT_SQUARE_OAUTH_SCOPES);

      if (!platformConfig.configured) {
        const connection = await upsertConnection({
          store,
          tenantConfig: resolvedTenantConfig,
          connection: {
            tenantId: scope.tenantId,
            locationId: scope.locationId,
            providerKey: 'square',
            providerKind: 'payment',
            status: 'not_connected',
            publicConfig: {
              environment: platformConfig.environment,
              checkoutSurface: 'web-payments',
              oauth: {
                configured: false,
                missing: platformConfig.missing,
                requestedScopes: scopes,
              },
            },
            scopes,
            errorMessage: 'Square OAuth platform credentials are not configured.',
            updatedBy: input.actor?.id ?? null,
          },
          now,
        });
        return {
          mode: 'placeholder',
          authorizationUrl: null,
          message: 'Square OAuth platform credentials are not configured yet.',
          missing: platformConfig.missing,
          connection: toProviderStatus(connection, getProviderDefinition('square')),
        };
      }

      const oauthState = crypto.randomBytes(24).toString('base64url');
      const authorizationUrl = buildSquareAuthorizationUrl({
        platformConfig,
        scopes,
        state: oauthState,
        redirectUri: input.redirectUri,
      });
      const connection = await upsertConnection({
        store,
        tenantConfig: resolvedTenantConfig,
        connection: {
          tenantId: scope.tenantId,
          locationId: scope.locationId,
          providerKey: 'square',
          providerKind: 'payment',
          status: 'connecting',
          publicConfig: {
            applicationId: platformConfig.applicationId,
            environment: platformConfig.environment,
            checkoutSurface: 'web-payments',
            oauth: {
              configured: true,
              state: oauthState,
              requestedScopes: scopes,
              redirectUri: input.redirectUri || platformConfig.redirectUri || '',
              startedAt: now().toISOString(),
            },
          },
          scopes,
          updatedBy: input.actor?.id ?? null,
        },
        now,
      });

      return {
        mode: 'oauth',
        authorizationUrl,
        state: oauthState,
        connection: toProviderStatus(connection, getProviderDefinition('square')),
      };
    },

    async completeSquareOAuth(input = {}) {
      const resolvedTenantConfig = await resolveTenantConfig({ store, tenantConfig });
      const scope = resolveScope({
        tenantId: input.tenantId || resolvedTenantConfig?.tenantId,
        locationId: input.tenantLocationId || input.businessLocationId || resolvedTenantConfig?.locationId,
      });
      const definition = getProviderDefinition('square');
      const existing = await getConnectionRecord({
        store,
        tenantConfig: resolvedTenantConfig,
        providerKey: 'square',
        scope,
        now,
      });
      const platformConfig = await getSquareOAuthPlatformConfig({
        store,
        platformProviderConfigs,
        environment: input.environment || existing?.publicConfig?.environment,
      });

      if (input.error) {
        const connection = await upsertConnection({
          store,
          tenantConfig: resolvedTenantConfig,
          connection: {
            ...existing,
            tenantId: scope.tenantId,
            locationId: scope.locationId,
            providerKey: 'square',
            providerKind: 'payment',
            status: 'error',
            errorMessage: input.errorDescription || input.error,
            updatedBy: input.actor?.id ?? null,
          },
          now,
        });
        return { mode: 'error', connection: toProviderStatus(connection, definition) };
      }

      const expectedState = existing?.publicConfig?.oauth?.state;
      if (expectedState && input.state !== expectedState) {
        throw providerError('PROVIDER_OAUTH_STATE_MISMATCH', 'Square OAuth state did not match the pending connection.', 400);
      }
      if (!input.code) {
        throw providerError('PROVIDER_OAUTH_CODE_REQUIRED', 'Square OAuth authorization code is required.', 400);
      }

      if (!platformConfig.configured) {
        const connection = await upsertConnection({
          store,
          tenantConfig: resolvedTenantConfig,
          connection: {
            ...existing,
            tenantId: scope.tenantId,
            locationId: scope.locationId,
            providerKey: 'square',
            providerKind: 'payment',
            status: 'error',
            publicConfig: {
              ...(existing?.publicConfig ?? {}),
              oauth: {
                ...(existing?.publicConfig?.oauth ?? {}),
                configured: false,
                missing: platformConfig.missing,
              },
            },
            errorMessage: 'Square OAuth platform credentials are not configured.',
            updatedBy: input.actor?.id ?? null,
          },
          now,
        });
        return {
          mode: 'placeholder',
          message: 'Square OAuth callback was received, but platform credentials are not configured.',
          missing: platformConfig.missing,
          connection: toProviderStatus(connection, definition),
        };
      }

      const token = await exchangeSquareOAuthCode({
        code: input.code,
        redirectUri: input.redirectUri,
        platformConfig,
        fetchImpl,
      });
      const scopes = normalizeScopes(existing?.scopes?.length ? existing.scopes : DEFAULT_SQUARE_OAUTH_SCOPES);
      const connection = await upsertConnection({
        store,
        tenantConfig: resolvedTenantConfig,
        connection: {
          ...existing,
          tenantId: scope.tenantId,
          locationId: scope.locationId,
          providerKey: 'square',
          providerKind: 'payment',
          status: 'connected',
          publicConfig: {
            ...(existing?.publicConfig ?? {}),
            applicationId: platformConfig.applicationId,
            environment: platformConfig.environment,
            checkoutSurface: existing?.publicConfig?.checkoutSurface || 'web-payments',
            tokenType: token.token_type || 'bearer',
            tokenExpiresAt: token.expires_at || null,
            oauth: {
              configured: true,
              connectedAt: now().toISOString(),
              requestedScopes: scopes,
            },
          },
          encryptedCredentials: {
            accessToken: token.access_token,
            refreshToken: token.refresh_token,
            tokenType: token.token_type || 'bearer',
            expiresAt: token.expires_at || null,
          },
          scopes,
          externalAccountId: token.merchant_id || existing?.externalAccountId || null,
          externalLocationId: input.externalLocationId || input.locationId || existing?.externalLocationId || null,
          errorMessage: null,
          updatedBy: input.actor?.id ?? null,
        },
        now,
      });

      return {
        mode: 'oauth',
        connection: toProviderStatus(connection, definition),
      };
    },
  };
}

export function providerConnectionsFromTenantConfig(tenantConfig = null, { now = () => new Date() } = {}) {
  const tenantId = tenantConfig?.tenantId || 'midway';
  const locationId = tenantConfig?.locationId || 'plain';
  const scope = { tenantId, locationId };
  return PROVIDER_DEFINITIONS
    .map(definition => connectionFromTenantProviderConfig({
      tenantConfig,
      providerKey: definition.providerKey,
      providerKind: definition.providerKind,
      scope,
      now,
    }))
    .filter(connection => connection.status !== 'not_connected' || hasAnyConfig(connection));
}

async function resolveTenantConfig({ store, tenantConfig }) {
  if (tenantConfig) return tenantConfig;
  return await store?.getTenantConfig?.() ?? null;
}

function getProviderDefinition(providerKey) {
  return PROVIDER_DEFINITIONS.find(definition => definition.providerKey === providerKey)
    ?? { providerKey, providerKind: 'messaging', displayName: providerKey, requiredFor: [] };
}

async function listConnectionRecords({ store, tenantConfig, scope }) {
  const rows = await store?.listProviderConnections?.(scope);
  if (rows?.length) return rows.map(normalizeProviderConnection);
  return providerConnectionsFromTenantConfig(tenantConfig);
}

async function getConnectionRecord({ store, tenantConfig, providerKey, scope, now }) {
  const stored = await store?.getProviderConnection?.({ ...scope, providerKey });
  if (stored) return normalizeProviderConnection(stored);
  return connectionFromTenantProviderConfig({
    tenantConfig,
    providerKey,
    providerKind: getProviderDefinition(providerKey).providerKind,
    scope,
    now,
  });
}

async function upsertConnection({ store, tenantConfig, connection, now }) {
  if (store?.upsertProviderConnection) {
    return normalizeProviderConnection(await store.upsertProviderConnection(connection));
  }
  return normalizeProviderConnection({
    ...connectionFromTenantProviderConfig({
      tenantConfig,
      providerKey: connection.providerKey,
      providerKind: connection.providerKind,
      scope: connection,
      now,
    }),
    ...connection,
    updatedAt: now().toISOString(),
  });
}

function connectionFromTenantProviderConfig({
  tenantConfig,
  providerKey,
  providerKind,
  scope,
  now = () => new Date(),
}) {
  const config = getProviderConfig(tenantConfig, providerKey);
  const createdAt = now().toISOString();
  const base = {
    tenantId: scope.tenantId,
    locationId: scope.locationId,
    providerKey,
    providerKind,
    status: config?.status || (hasAnyConfig({ publicConfig: config }) ? 'configured' : 'not_connected'),
    publicConfig: {},
    secretRef: config?.secretRef || null,
    encryptedCredentials: {},
    scopes: normalizeScopes(config?.scopes || []),
    externalAccountId: config?.externalAccountId || null,
    externalLocationId: config?.externalLocationId || config?.locationId || null,
    lastSyncAt: config?.lastSyncAt || null,
    errorMessage: config?.errorMessage || null,
    updatedBy: null,
    createdAt,
    updatedAt: createdAt,
  };

  if (providerKey === 'square') {
    return normalizeProviderConnection({
      ...base,
      status: config?.status || (config?.accessToken || config?.secretRef ? 'connected' : 'not_connected'),
      publicConfig: pickDefined({
        applicationId: config?.applicationId,
        locationId: config?.locationId,
        environment: config?.environment,
        checkoutSurface: config?.checkoutSurface,
        strictCheckout: config?.strictCheckout,
        strictRefunds: config?.strictRefunds,
        apiVersion: config?.apiVersion,
        rvVariationIds: config?.rvVariationIds,
      }),
      encryptedCredentials: pickDefined({
        accessToken: config?.accessToken,
        webhookSignatureKey: config?.webhookSignatureKey,
      }),
    });
  }

  if (providerKey === 'email') {
    return normalizeProviderConnection({
      ...base,
      status: config?.status || (config?.bookingWebhookUrl || config?.webhookUrl || config?.secretRef ? 'connected' : 'not_connected'),
      publicConfig: pickDefined({
        from: config?.from,
        providerName: config?.providerName,
      }),
      encryptedCredentials: pickDefined({
        bookingWebhookUrl: config?.bookingWebhookUrl,
        webhookUrl: config?.webhookUrl,
      }),
    });
  }

  if (providerKey === 'slack') {
    return normalizeProviderConnection({
      ...base,
      status: config?.status || (config?.webhookUrl || config?.secretRef ? 'connected' : 'not_connected'),
      publicConfig: pickDefined({
        channel: config?.channel,
        providerName: config?.providerName,
      }),
      encryptedCredentials: pickDefined({
        webhookUrl: config?.webhookUrl,
      }),
    });
  }

  if (providerKey === 'instagram') {
    const handle = tenantConfig?.business?.instagramHandle || '';
    const profileUrl = tenantConfig?.business?.instagramUrl || '';
    const posts = tenantConfig?.publicSite?.instagramPosts || [];
    const accessToken = config?.accessToken || config?.access_token || '';
    const instagramUserId = config?.instagramUserId || config?.instagram_user_id || config?.userId || config?.user_id || '';
    const fullyConfigured = Boolean(accessToken && instagramUserId);
    return normalizeProviderConnection({
      ...base,
      status: fullyConfigured ? 'connected' : 'not_connected',
      externalAccountId: config?.externalAccountId || instagramUserId || null,
      publicConfig: pickDefined({
        handle,
        profileUrl,
        postsConfigured: posts.length,
        feedSource: fullyConfigured ? 'Instagram Graph API' : '',
        feedLimit: config?.feedLimit,
        apiVersion: config?.apiVersion,
        apiBaseUrl: config?.apiBaseUrl,
        tokenType: config?.tokenType,
        tokenExpiresAt: config?.tokenExpiresAt || config?.expiresAt,
        providerName: config?.providerName,
      }),
      encryptedCredentials: pickDefined({
        accessToken,
      }),
    });
  }

  if (providerKey === 'openai') {
    return normalizeProviderConnection({
      ...base,
      status: config?.status || (config?.apiKey || config?.secretRef ? 'connected' : 'not_connected'),
      publicConfig: pickDefined({
        model: config?.model,
        reasoningEffort: config?.reasoningEffort,
      }),
      encryptedCredentials: {},
    });
  }

  return normalizeProviderConnection(base);
}

function providerRuntimeConfig(connection, definition, env = process.env) {
  const normalized = normalizeProviderConnection(connection);
  let apiKey;
  if (definition.providerKey === 'openai' && normalized.encryptedCredentials?.apiKeyCiphertext) {
    // A key encrypted under a different server secret must not take the whole
    // admin down — treat it as missing so the owner can simply paste it again.
    try {
      apiKey = decryptProviderSecret(normalized.encryptedCredentials.apiKeyCiphertext, env);
    } catch {
      apiKey = undefined;
    }
  }
  return {
    providerKey: definition.providerKey,
    providerKind: definition.providerKind,
    status: normalized.status,
    ...normalized.publicConfig,
    ...(definition.providerKey === 'openai' ? pickDefined({ apiKey }) : normalized.encryptedCredentials),
    secretRef: normalized.secretRef,
    scopes: normalized.scopes,
    externalAccountId: normalized.externalAccountId,
    externalLocationId: normalized.externalLocationId,
  };
}

function toProviderStatus(connection, definition, env = process.env) {
  const normalized = normalizeProviderConnection(connection);
  const credentialKeys = Object.keys(normalized.encryptedCredentials || {});
  const missingInstagramCredentials = definition.providerKey === 'instagram'
    && !(normalized.encryptedCredentials?.accessToken && normalized.externalAccountId);
  // A "connected" OpenAI row whose key cannot be decrypted (encryption secret
  // changed) must not report connected — the owner needs to paste the key again.
  let unreadableOpenAiKey = false;
  if (definition.providerKey === 'openai' && normalized.status === 'connected' && normalized.encryptedCredentials?.apiKeyCiphertext) {
    try { decryptProviderSecret(normalized.encryptedCredentials.apiKeyCiphertext, env); } catch { unreadableOpenAiKey = true; }
  }
  if (unreadableOpenAiKey) {
    return {
      providerKey: definition.providerKey,
      providerKind: definition.providerKind,
      displayName: definition.displayName,
      requiredFor: definition.requiredFor,
      status: 'error',
      publicConfig: normalized.publicConfig,
      scopes: normalized.scopes,
      externalAccountId: normalized.externalAccountId,
      externalLocationId: normalized.externalLocationId,
      lastSyncAt: normalized.lastSyncAt,
      errorMessage: 'The saved key cannot be read on this server. Paste the API key again to reconnect.',
      hasSecretRef: Boolean(normalized.secretRef),
      hasEncryptedCredentials: credentialKeys.length > 0,
      credentialKeys,
      updatedAt: normalized.updatedAt,
    };
  }
  return {
    providerKey: definition.providerKey,
    providerKind: definition.providerKind,
    displayName: definition.displayName,
    requiredFor: definition.requiredFor,
    status: missingInstagramCredentials ? 'not_connected' : normalized.status,
    publicConfig: normalized.publicConfig,
    scopes: normalized.scopes,
    externalAccountId: normalized.externalAccountId,
    externalLocationId: normalized.externalLocationId,
    lastSyncAt: normalized.lastSyncAt,
    errorMessage: missingInstagramCredentials
      ? 'Instagram API feed is missing an access token or user ID.'
      : normalized.errorMessage,
    hasSecretRef: Boolean(normalized.secretRef),
    hasEncryptedCredentials: credentialKeys.length > 0,
    credentialKeys,
    updatedAt: normalized.updatedAt,
  };
}

function openAiStatus(connection, definition, env) {
  const normalized = normalizeProviderConnection(connection);
  let stored = Boolean(normalized.encryptedCredentials?.apiKeyCiphertext);
  // A stored key only counts if THIS server can actually decrypt it — a key
  // saved under a different encryption secret must surface as disconnected so
  // the owner knows to paste it again.
  if (stored) {
    try { decryptProviderSecret(normalized.encryptedCredentials.apiKeyCiphertext, env); } catch { stored = false; }
  }
  const envKey = validEnvOpenAiKey(env);
  const status = stored || envKey ? 'connected' : 'not_connected';
  return {
    ...toProviderStatus(normalized, definition),
    status,
    ...(stored || envKey ? {} : { errorMessage: 'The saved key cannot be read on this server. Paste the API key again to reconnect.' }),
    hasEncryptedCredentials: stored,
    credentialKeys: stored ? ['apiKey'] : [],
    publicConfig: {
      model: normalizeOpenAiModel(normalized.publicConfig?.model || env.OPENAI_MODEL),
      reasoningEffort: normalizeOpenAiReasoning(normalized.publicConfig?.reasoningEffort || env.OPENAI_REASONING_EFFORT),
      keyEnding: stored ? normalized.publicConfig?.keyEnding || null : (envKey ? envKey.slice(-4) : null),
      keySource: stored ? 'store_settings' : (envKey ? 'server_environment' : null),
    },
  };
}

export function normalizeProviderConnection(input = {}) {
  return {
    id: input.id || null,
    tenantId: input.tenantId || input.tenant_id || 'midway',
    locationId: input.locationId ?? input.location_id ?? 'plain',
    providerKey: input.providerKey || input.provider_key,
    providerKind: input.providerKind || input.provider_kind || 'messaging',
    status: normalizeStatus(input.status),
    publicConfig: cloneJson(input.publicConfig ?? input.public_config ?? {}),
    secretRef: input.secretRef ?? input.secret_ref ?? null,
    encryptedCredentials: cloneJson(input.encryptedCredentials ?? input.encrypted_credentials ?? {}),
    scopes: normalizeScopes(input.scopes || []),
    externalAccountId: input.externalAccountId ?? input.external_account_id ?? null,
    externalLocationId: input.externalLocationId ?? input.external_location_id ?? null,
    lastSyncAt: input.lastSyncAt ?? input.last_sync_at ?? null,
    errorMessage: input.errorMessage ?? input.error_message ?? null,
    updatedBy: input.updatedBy ?? input.updated_by ?? null,
    createdAt: input.createdAt ?? input.created_at ?? null,
    updatedAt: input.updatedAt ?? input.updated_at ?? null,
  };
}

async function getSquareOAuthPlatformConfig({ store, platformProviderConfigs = [], environment } = {}) {
  const configuredRecord = await resolvePlatformProviderConfig({
    store,
    platformProviderConfigs,
    providerKey: 'square',
    environment,
  });
  const publicConfig = cloneJson(configuredRecord?.publicConfig ?? configuredRecord?.public_config ?? {});
  const credentials = cloneJson(configuredRecord?.encryptedCredentials ?? configuredRecord?.encrypted_credentials ?? {});
  const resolvedEnvironment = normalizeSquareEnvironment(
    configuredRecord?.environment
      || publicConfig.environment
  );
  const applicationId = configuredRecord?.applicationId
    || publicConfig.applicationId
    || publicConfig.application_id;
  const clientSecret = configuredRecord?.clientSecret
    || credentials.clientSecret
    || credentials.client_secret;
  const redirectUri = configuredRecord?.redirectUri
    || publicConfig.redirectUri
    || publicConfig.redirect_uri;
  const scopes = normalizeScopes(
    configuredRecord?.scopes
      || publicConfig.scopes
      || [],
  );
  const missing = [
    ['platform_provider_configs.square.environment', resolvedEnvironment],
    ['platform_provider_configs.square.public_config.applicationId', applicationId],
    ['platform_provider_configs.square.encrypted_credentials.clientSecret', clientSecret],
  ].filter(([, value]) => !value).map(([name]) => name);

  return {
    environment: resolvedEnvironment,
    applicationId,
    clientSecret,
    redirectUri,
    scopes,
    configured: missing.length === 0,
    missing,
  };
}

async function getInstagramOAuthPlatformConfig({ store, platformProviderConfigs = [], env = process.env } = {}) {
  const configuredRecord = await resolvePlatformProviderConfig({
    store,
    platformProviderConfigs,
    providerKey: 'instagram',
  });
  const publicConfig = cloneJson(configuredRecord?.publicConfig ?? configuredRecord?.public_config ?? {});
  const credentials = cloneJson(configuredRecord?.encryptedCredentials ?? configuredRecord?.encrypted_credentials ?? {});
  const applicationId = configuredRecord?.applicationId
    || publicConfig.applicationId
    || publicConfig.application_id
    || publicConfig.clientId
    || publicConfig.client_id
    || String(env.INSTAGRAM_APP_ID || '').trim();
  const clientSecret = configuredRecord?.clientSecret
    || credentials.clientSecret
    || credentials.client_secret
    || credentials.appSecret
    || credentials.app_secret
    || String(env.INSTAGRAM_APP_SECRET || '').trim();
  const redirectUri = configuredRecord?.redirectUri
    || publicConfig.redirectUri
    || publicConfig.redirect_uri
    || String(env.INSTAGRAM_REDIRECT_URI || '').trim()
    || undefined;
  const scopes = normalizeScopes(
    configuredRecord?.scopes
      || publicConfig.scopes
      || DEFAULT_INSTAGRAM_OAUTH_SCOPES,
  );
  const apiVersion = publicConfig.apiVersion || publicConfig.api_version || DEFAULT_INSTAGRAM_GRAPH_VERSION;
  const apiBaseUrl = publicConfig.apiBaseUrl || publicConfig.api_base_url || 'https://graph.instagram.com';
  const feedLimit = Number(publicConfig.feedLimit || publicConfig.feed_limit || 6);
  const missing = [
    ['INSTAGRAM_APP_ID', applicationId],
    ['INSTAGRAM_APP_SECRET', clientSecret],
  ].filter(([, value]) => !value).map(([name]) => name);

  return {
    providerKey: 'instagram',
    applicationId,
    clientSecret,
    redirectUri,
    scopes,
    apiVersion,
    apiBaseUrl,
    feedLimit: Number.isFinite(feedLimit) ? feedLimit : 6,
    configured: missing.length === 0,
    missing,
  };
}

async function resolvePlatformProviderConfig({ store, platformProviderConfigs, providerKey, environment }) {
  const requestedEnvironment = providerKey === 'square' ? normalizeSquareEnvironment(environment) : environment;
  const stored = await store?.getPlatformProviderConfig?.({
    providerKey,
    environment: requestedEnvironment,
  });
  if (stored) return stored;

  return findPlatformProviderConfig(platformProviderConfigs, {
    providerKey,
    environment: requestedEnvironment,
  });
}

function findPlatformProviderConfig(records, { providerKey, environment } = {}) {
  if (!Array.isArray(records)) return null;
  const matches = records.filter(record => (
    (record.providerKey || record.provider_key) === providerKey
    && (!environment || normalizeSquareEnvironment(record.environment || record.publicConfig?.environment || record.public_config?.environment) === environment)
  ));
  return matches.find(record => record.status !== 'disabled' && record.status !== 'inactive')
    ?? matches[0]
    ?? null;
}

function normalizeSquareEnvironment(value) {
  const normalized = String(value || '').trim();
  if (!normalized) return '';
  return normalized === 'production' ? 'production' : 'sandbox';
}

function normalizeIsoDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function shouldRefreshToken(tokenExpiresAt, checkedAt, refreshWithinDays) {
  if (!tokenExpiresAt) return true;
  const expiresAt = new Date(tokenExpiresAt);
  if (Number.isNaN(expiresAt.getTime())) return true;
  const thresholdMs = Math.max(1, refreshWithinDays) * 86400000;
  return expiresAt.getTime() - checkedAt.getTime() <= thresholdMs;
}

function buildSquareAuthorizationUrl({ platformConfig, scopes, state, redirectUri }) {
  const baseUrl = platformConfig.environment === 'production'
    ? 'https://connect.squareup.com/oauth2/authorize'
    : 'https://connect.squareupsandbox.com/oauth2/authorize';
  const url = new URL(baseUrl);
  url.searchParams.set('client_id', platformConfig.applicationId);
  url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('state', state);
  if (platformConfig.environment === 'production') url.searchParams.set('session', 'false');
  if (redirectUri || platformConfig.redirectUri) url.searchParams.set('redirect_uri', redirectUri || platformConfig.redirectUri);
  return url.toString();
}

function buildInstagramAuthorizationUrl({ platformConfig, scopes, state, redirectUri }) {
  const url = new URL('https://www.instagram.com/oauth/authorize');
  url.searchParams.set('enable_fb_login', '0');
  url.searchParams.set('force_authentication', '1');
  url.searchParams.set('client_id', platformConfig.applicationId);
  url.searchParams.set('redirect_uri', redirectUri || platformConfig.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', scopes.join(','));
  url.searchParams.set('state', state);
  return url.toString();
}

function preferredOAuthRedirectUri({ inputRedirectUri, platformRedirectUri, pendingRedirectUri } = {}) {
  return pendingRedirectUri || platformRedirectUri || inputRedirectUri || '';
}

async function fetchInstagramTokenProfile({ accessToken, apiBaseUrl = 'https://graph.instagram.com', fetchImpl }) {
  const url = new URL('/me', apiBaseUrl);
  url.searchParams.set('fields', 'id,username');
  url.searchParams.set('access_token', accessToken);
  const response = await fetchImpl(url.toString(), { method: 'GET' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id) {
    throw providerError(
      'INSTAGRAM_TOKEN_PROFILE_FAILED',
      data.error?.message || 'Instagram token could not be verified. Paste a valid long-lived token or use Connect Instagram.',
      400,
    );
  }
  return data;
}

async function exchangeSquareOAuthCode({ code, redirectUri, platformConfig, fetchImpl }) {
  const tokenUrl = platformConfig.environment === 'production'
    ? 'https://connect.squareup.com/oauth2/token'
    : 'https://connect.squareupsandbox.com/oauth2/token';
  const body = {
    client_id: platformConfig.applicationId,
    client_secret: platformConfig.clientSecret,
    code,
    grant_type: 'authorization_code',
  };
  if (redirectUri || platformConfig.redirectUri) body.redirect_uri = redirectUri || platformConfig.redirectUri;

  const response = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Square-Version': SQUARE_OAUTH_API_VERSION,
    },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.errors?.[0]?.detail || data.errors?.[0]?.code || `Square OAuth token exchange failed with ${response.status}`;
    throw providerError('PROVIDER_OAUTH_EXCHANGE_FAILED', message, 502);
  }
  if (!data.access_token || !data.refresh_token) {
    throw providerError('PROVIDER_OAUTH_TOKEN_INVALID', 'Square OAuth token response did not include the expected credentials.', 502);
  }
  return data;
}

function normalizeScopes(scopes) {
  const values = Array.isArray(scopes) ? scopes : String(scopes || '').split(/[\s,]+/);
  return [...new Set(values.map(value => String(value || '').trim()).filter(Boolean))];
}

function normalizeStatus(status) {
  if (status === 'configured') return 'connected';
  return [
    'not_connected',
    'connecting',
    'connected',
    'degraded',
    'expired',
    'revoked',
    'error',
  ].includes(status) ? status : 'not_connected';
}

function resolveScope({ tenantId, locationId } = {}) {
  return {
    tenantId: tenantId || 'midway',
    locationId: locationId || 'plain',
  };
}

function hasAnyConfig(connection = {}) {
  return Object.keys(connection.publicConfig || {}).length > 0
    || Object.keys(connection.encryptedCredentials || {}).length > 0
    || Boolean(connection.secretRef);
}

function pickDefined(values) {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => (
    value !== undefined && value !== null && value !== ''
  )));
}

function cloneJson(value) {
  return structuredClone(value || {});
}

function normalizeOpenAiModel(value) {
  return String(value || 'gpt-5.6-terra').trim() || 'gpt-5.6-terra';
}

function normalizeOpenAiReasoning(value) {
  const effort = String(value || 'low').trim().toLowerCase();
  return ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort) ? effort : 'low';
}

function isLikelyOpenAiApiKey(value) {
  const key = String(value || '').trim();
  return key.startsWith('sk-') && key.length >= 24 && !/\s/.test(key);
}

function validEnvOpenAiKey(env = process.env) {
  const key = String(env.OPENAI_API_KEY || '').trim();
  return isLikelyOpenAiApiKey(key) ? key : '';
}

function providerEncryptionKey(env = process.env) {
  const secret = String(
    env.PROVIDER_CREDENTIALS_ENCRYPTION_KEY
    || env.ADMIN_SESSION_SECRET
    || env.ADMIN_OWNER_TOKEN
    || env.MIDWAY_ADMIN_TOKEN
    || (env.NODE_ENV === 'production' ? '' : 'midway-local-provider-credentials'),
  ).trim();
  if (!secret) {
    throw providerError(
      'PROVIDER_ENCRYPTION_NOT_CONFIGURED',
      'Server-side credential encryption is not configured.',
      500,
    );
  }
  return crypto.createHash('sha256').update(secret).digest();
}

export function encryptProviderSecret(value, env) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', providerEncryptionKey(env), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptProviderSecret(value, env) {
  const [version, ivRaw, tagRaw, encryptedRaw] = String(value || '').split('.');
  if (version !== 'v1' || !ivRaw || !tagRaw || !encryptedRaw) {
    throw providerError('PROVIDER_CREDENTIAL_INVALID', 'The saved OpenAI credential cannot be read.', 500);
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', providerEncryptionKey(env), Buffer.from(ivRaw, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagRaw, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(encryptedRaw, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw providerError('PROVIDER_CREDENTIAL_INVALID', 'The saved OpenAI credential cannot be read.', 500);
  }
}

function providerError(code, message, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
