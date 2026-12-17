import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  getProviderCredential,
  PROVIDER_AUTH_METADATA,
  setProviderApiKey,
  setProviderOAuthClientConfig,
  setProviderOAuthTokens,
} from "./auth-store.js";

export interface OAuthFlowStartResult {
  flowId: string;
  providerId: string;
  mode: "oauth_pkce" | "oauth_device" | "guided_api_key";
  authUrl: string;
  userCode?: string;
  expiresInSec?: number;
  message: string;
}

export interface OAuthFlowCompletion {
  flowId: string;
  providerId: string;
  ok: boolean;
  accountLabel?: string;
  error?: string;
}

interface ActiveFlow {
  providerId: string;
  cancel: () => void;
}

const activeFlows = new Map<string, ActiveFlow>();

export function generateCodeVerifier(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function generateCodeChallenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderBrowserResultHtml(ok: boolean, title: string, detail: string): string {
  const accent = ok ? "#16a34a" : "#dc2626";
  const badge = ok ? "Connected" : "Authorization Failed";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Anvil — ${escapeHtml(title)}</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
      background: #0f1115;
      color: #f4f4f5;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
    }
    .card {
      background: #181b22;
      border: 1px solid #2a2f3a;
      border-radius: 14px;
      padding: 32px 36px;
      max-width: 440px;
      text-align: center;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    .pill {
      display: inline-block;
      background: ${accent}22;
      color: ${accent};
      border: 1px solid ${accent}55;
      border-radius: 999px;
      padding: 4px 12px;
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 14px;
    }
    h1 { font-size: 20px; margin: 0 0 10px 0; }
    p { font-size: 14px; color: #a1a1aa; line-height: 1.5; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <div class="pill">${badge}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
</body>
</html>`;
}

export function cancelOAuthFlow(flowId?: string): void {
  if (!flowId) {
    for (const [id, flow] of activeFlows.entries()) {
      flow.cancel();
      activeFlows.delete(id);
    }
    return;
  }
  const existing = activeFlows.get(flowId);
  if (existing) {
    existing.cancel();
    activeFlows.delete(flowId);
  }
}

function cancelFlowsForProvider(providerId: string): void {
  for (const [id, flow] of activeFlows.entries()) {
    if (flow.providerId === providerId) {
      flow.cancel();
      activeFlows.delete(id);
    }
  }
}

export async function startProviderSafariAuth(
  providerId: string,
  options: {
    clientId?: string;
    clientSecret?: string;
    onComplete?: (result: OAuthFlowCompletion) => void;
  } = {}
): Promise<OAuthFlowStartResult> {
  cancelFlowsForProvider(providerId);

  if (providerId === "openrouter") {
    return startOpenRouterPkceFlow(options.onComplete);
  }

  if (providerId === "gemini") {
    const stored = getProviderCredential("gemini");
    const effectiveClientId =
      options.clientId?.trim() ||
      stored?.oauthClientId ||
      process.env.ANVIL_GOOGLE_OAUTH_CLIENT_ID;
    const effectiveClientSecret =
      options.clientSecret?.trim() ||
      stored?.oauthClientSecret ||
      process.env.ANVIL_GOOGLE_OAUTH_CLIENT_SECRET;

    if (effectiveClientId) {
      setProviderOAuthClientConfig("gemini", effectiveClientId, effectiveClientSecret);
      return startGooglePkceFlow(effectiveClientId, effectiveClientSecret, options.onComplete);
    }
  }

  if (providerId === "github-models") {
    const stored = getProviderCredential("github-models");
    const effectiveClientId =
      options.clientId?.trim() ||
      stored?.oauthClientId ||
      process.env.ANVIL_GITHUB_OAUTH_CLIENT_ID;
    if (effectiveClientId) {
      setProviderOAuthClientConfig("github-models", effectiveClientId);
      return startGitHubDeviceFlow(effectiveClientId, options.onComplete);
    }
  }

  const meta = PROVIDER_AUTH_METADATA[providerId];
  const consoleUrl = meta?.consoleUrl || "https://openrouter.ai/keys";
  return {
    flowId: `guide_${crypto.randomBytes(6).toString("hex")}`,
    providerId,
    mode: "guided_api_key",
    authUrl: consoleUrl,
    message:
      "Opened provider console in Safari. Create or copy your API key, then paste it below to connect.",
  };
}

async function startOpenRouterPkceFlow(
  onComplete?: (result: OAuthFlowCompletion) => void
): Promise<OAuthFlowStartResult> {
  const flowId = `or_${crypto.randomBytes(6).toString("hex")}`;
  const verifier = generateCodeVerifier();
  const challenge = generateCodeChallenge(verifier);

  return new Promise((resolve, reject) => {
    let finished = false;
    let timeoutHandle: NodeJS.Timeout | undefined;

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
        if (reqUrl.pathname !== "/callback") {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Not found");
          return;
        }
        const code = reqUrl.searchParams.get("code");
        if (!code) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            renderBrowserResultHtml(
              false,
              "Missing OpenRouter Code",
              "No authorization code was returned. Please retry login from Anvil Settings."
            )
          );
          finish({ flowId, providerId: "openrouter", ok: false, error: "Missing authorization code" });
          return;
        }

        const tokenResp = await fetch("https://openrouter.ai/api/v1/auth/keys", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code,
            code_verifier: verifier,
            code_challenge_method: "S256",
          }),
        });

        if (!tokenResp.ok) {
          const text = await tokenResp.text().catch(() => "");
          throw new Error(`OpenRouter key exchange failed (${tokenResp.status}): ${text.slice(0, 200)}`);
        }

        const data = (await tokenResp.json()) as { key?: string };
        if (!data.key) {
          throw new Error("OpenRouter did not return an API key.");
        }

        setProviderApiKey("openrouter", data.key, {
          authMethod: "oauth_pkce",
          accountLabel: "OpenRouter (Safari OAuth)",
        });

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          renderBrowserResultHtml(
            true,
            "OpenRouter Connected",
            "Your OpenRouter account is now authorized in Anvil. You can close this Safari tab and return to Anvil."
          )
        );
        finish({
          flowId,
          providerId: "openrouter",
          ok: true,
          accountLabel: "OpenRouter (Safari OAuth)",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderBrowserResultHtml(false, "OpenRouter Login Failed", msg));
        finish({ flowId, providerId: "openrouter", ok: false, error: msg });
      }
    });

    const finish = (outcome: OAuthFlowCompletion) => {
      if (finished) return;
      finished = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      activeFlows.delete(flowId);
      try {
        server.close();
      } catch {
        // ignore
      }
      onComplete?.(outcome);
    };

    server.on("error", (err) => {
      if (!finished) reject(err);
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      const callbackUrl = `http://127.0.0.1:${addr.port}/callback`;
      const authUrl =
        `https://openrouter.ai/auth?callback_url=${encodeURIComponent(callbackUrl)}` +
        `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`;

      timeoutHandle = setTimeout(() => {
        finish({
          flowId,
          providerId: "openrouter",
          ok: false,
          error: "Authorization timed out after 5 minutes.",
        });
      }, 5 * 60 * 1000);

      activeFlows.set(flowId, {
        providerId: "openrouter",
        cancel: () => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          try {
            server.close();
          } catch {
            // ignore
          }
          finished = true;
        },
      });

      resolve({
        flowId,
        providerId: "openrouter",
        mode: "oauth_pkce",
        authUrl,
        expiresInSec: 300,
        message: "Opened OpenRouter in Safari. Approve access to finish connecting automatically.",
      });
    });
  });
}

async function startGooglePkceFlow(
  clientId: string,
  clientSecret: string | undefined,
  onComplete?: (result: OAuthFlowCompletion) => void
): Promise<OAuthFlowStartResult> {
  const flowId = `goog_${crypto.randomBytes(6).toString("hex")}`;
  const verifier = generateCodeVerifier();
  const challenge = generateCodeChallenge(verifier);
  const state = crypto.randomBytes(16).toString("hex");

  return new Promise((resolve, reject) => {
    let finished = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let redirectUri = "";

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
        if (reqUrl.pathname !== "/callback") {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Not found");
          return;
        }
        const returnedState = reqUrl.searchParams.get("state");
        const errorParam = reqUrl.searchParams.get("error");
        const code = reqUrl.searchParams.get("code");

        if (errorParam) {
          throw new Error(`Google authorization declined: ${errorParam}`);
        }
        if (!code || returnedState !== state) {
          throw new Error("Invalid OAuth state or missing authorization code.");
        }

        const body = new URLSearchParams({
          client_id: clientId,
          code,
          code_verifier: verifier,
          grant_type: "authorization_code",
          redirect_uri: redirectUri,
        });
        if (clientSecret) {
          body.set("client_secret", clientSecret);
        }

        const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });

        if (!tokenResp.ok) {
          const text = await tokenResp.text().catch(() => "");
          throw new Error(`Google token exchange failed (${tokenResp.status}): ${text.slice(0, 220)}`);
        }

        const tokens = (await tokenResp.json()) as {
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
        };
        if (!tokens.access_token) {
          throw new Error("Google OAuth did not return an access token.");
        }

        let accountLabel = "Google Account";
        try {
          const profileResp = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
            headers: { Authorization: `Bearer ${tokens.access_token}` },
          });
          if (profileResp.ok) {
            const profile = (await profileResp.json()) as { email?: string; name?: string };
            if (profile.email) accountLabel = profile.email;
            else if (profile.name) accountLabel = profile.name;
          }
        } catch {
          // optional userinfo lookup
        }

        const expiresAt = tokens.expires_in
          ? Date.now() + tokens.expires_in * 1000
          : Date.now() + 3600 * 1000;

        setProviderOAuthTokens("gemini", {
          authMethod: "oauth_pkce",
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt,
          accountLabel,
          oauthClientId: clientId,
          oauthClientSecret: clientSecret,
        });

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          renderBrowserResultHtml(
            true,
            "Google Gemini Connected",
            `Authorized as ${accountLabel}. You can close this Safari tab and return to Anvil.`
          )
        );
        finish({ flowId, providerId: "gemini", ok: true, accountLabel });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderBrowserResultHtml(false, "Google Sign-In Failed", msg));
        finish({ flowId, providerId: "gemini", ok: false, error: msg });
      }
    });

    const finish = (outcome: OAuthFlowCompletion) => {
      if (finished) return;
      finished = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      activeFlows.delete(flowId);
      try {
        server.close();
      } catch {
        // ignore
      }
      onComplete?.(outcome);
    };

    server.on("error", (err) => {
      if (!finished) reject(err);
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      redirectUri = `http://127.0.0.1:${addr.port}/callback`;
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "https://www.googleapis.com/auth/generative-language openid email",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        access_type: "offline",
        prompt: "consent",
      });
      const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;

      timeoutHandle = setTimeout(() => {
        finish({
          flowId,
          providerId: "gemini",
          ok: false,
          error: "Google sign-in timed out after 5 minutes.",
        });
      }, 5 * 60 * 1000);

      activeFlows.set(flowId, {
        providerId: "gemini",
        cancel: () => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          try {
            server.close();
          } catch {
            // ignore
          }
          finished = true;
        },
      });

      resolve({
        flowId,
        providerId: "gemini",
        mode: "oauth_pkce",
        authUrl,
        expiresInSec: 300,
        message: "Opened Google Sign-In in Safari. Complete authorization to connect Gemini.",
      });
    });
  });
}

async function startGitHubDeviceFlow(
  clientId: string,
  onComplete?: (result: OAuthFlowCompletion) => void
): Promise<OAuthFlowStartResult> {
  const flowId = `gh_${crypto.randomBytes(6).toString("hex")}`;
  const resp = await fetch("https://github.com/login/device/code", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: clientId,
      scope: "read:user",
    }).toString(),
  });

  if (!resp.ok) {
    throw new Error(`GitHub device code request failed (${resp.status})`);
  }

  const data = (await resp.json()) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    expires_in?: number;
    interval?: number;
    error_description?: string;
  };

  if (!data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error(data.error_description || "Invalid GitHub device flow response");
  }

  let cancelled = false;
  const intervalMs = Math.max(5, data.interval ?? 5) * 1000;
  const deadline = Date.now() + (data.expires_in ?? 600) * 1000;
  let timer: NodeJS.Timeout | undefined;

  const poll = async () => {
    if (cancelled) return;
    if (Date.now() > deadline) {
      activeFlows.delete(flowId);
      onComplete?.({
        flowId,
        providerId: "github-models",
        ok: false,
        error: "GitHub device authorization expired.",
      });
      return;
    }

    try {
      const tokenResp = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: clientId,
          device_code: data.device_code!,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }).toString(),
      });
      const tok = (await tokenResp.json()) as {
        access_token?: string;
        error?: string;
        error_description?: string;
      };

      if (tok.access_token) {
        let accountLabel = "GitHub Account";
        try {
          const userResp = await fetch("https://api.github.com/user", {
            headers: {
              Authorization: `Bearer ${tok.access_token}`,
              "User-Agent": "anvil-code",
            },
          });
          if (userResp.ok) {
            const u = (await userResp.json()) as { login?: string };
            if (u.login) accountLabel = `@${u.login}`;
          }
        } catch {
          // ignore
        }

        setProviderApiKey("github-models", tok.access_token, {
          authMethod: "oauth_device",
          accountLabel,
        });
        activeFlows.delete(flowId);
        onComplete?.({ flowId, providerId: "github-models", ok: true, accountLabel });
        return;
      }

      if (tok.error === "authorization_pending" || tok.error === "slow_down") {
        const nextDelay = tok.error === "slow_down" ? intervalMs + 5000 : intervalMs;
        timer = setTimeout(poll, nextDelay);
        return;
      }

      activeFlows.delete(flowId);
      onComplete?.({
        flowId,
        providerId: "github-models",
        ok: false,
        error: tok.error_description || tok.error || "GitHub authorization failed",
      });
    } catch {
      timer = setTimeout(poll, intervalMs);
    }
  };

  timer = setTimeout(poll, intervalMs);
  activeFlows.set(flowId, {
    providerId: "github-models",
    cancel: () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    },
  });

  return {
    flowId,
    providerId: "github-models",
    mode: "oauth_device",
    authUrl: data.verification_uri,
    userCode: data.user_code,
    expiresInSec: data.expires_in ?? 600,
    message: `Enter code ${data.user_code} in Safari to authorize GitHub Models.`,
  };
}

export async function refreshGoogleAccessTokenIfNeeded(): Promise<string | undefined> {
  const cred = getProviderCredential("gemini");
  if (!cred?.accessToken) return undefined;
  const needsRefresh =
    cred.expiresAt !== undefined && Date.now() >= cred.expiresAt - 60_000;
  if (!needsRefresh) return cred.accessToken;

  if (!cred.refreshToken || !cred.oauthClientId) {
    return cred.accessToken;
  }

  try {
    const body = new URLSearchParams({
      client_id: cred.oauthClientId,
      refresh_token: cred.refreshToken,
      grant_type: "refresh_token",
    });
    if (cred.oauthClientSecret) {
      body.set("client_secret", cred.oauthClientSecret);
    }
    const resp = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!resp.ok) return cred.accessToken;
    const data = (await resp.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) return cred.accessToken;
    setProviderOAuthTokens("gemini", {
      authMethod: "oauth_pkce",
      accessToken: data.access_token,
      refreshToken: cred.refreshToken,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
      accountLabel: cred.accountLabel,
      oauthClientId: cred.oauthClientId,
      oauthClientSecret: cred.oauthClientSecret,
    });
    return data.access_token;
  } catch {
    return cred.accessToken;
  }
}

export {
  checkModelHealth,
  testProviderConnection,
  type ModelHealthResult,
} from "./health.js";
