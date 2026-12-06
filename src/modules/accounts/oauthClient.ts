import { randomUUID } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import * as vscode from "vscode";

const GOOGLE_OAUTH_CLIENT_ID =
  "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const GOOGLE_OAUTH_CLIENT_SECRET = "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";
const GOOGLE_OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const GOOGLE_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs"
].join(" ");

export interface OAuthTokenResponse {
  accessToken: string;
  refreshToken: string;
  expiryTimestamp: number;
}

export interface GoogleUserProfile {
  email: string;
  name?: string;
}

function postForm<T>(urlStr: string, form: Record<string, string>, timeoutMs = 15_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const body = new URLSearchParams(form).toString();
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": String(Buffer.byteLength(body))
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const code = res.statusCode ?? 0;
          try {
            const parsed = JSON.parse(text) as T & { error?: string; error_description?: string };
            if (code >= 200 && code < 300) {
              resolve(parsed);
            } else {
              reject(
                new Error(
                  `oauth_http_${code}: ${parsed.error_description || parsed.error || text.slice(0, 160)}`
                )
              );
            }
          } catch {
            reject(new Error(`oauth_http_${code}: ${text.slice(0, 160)}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("oauth_request_timeout")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function getJson<T>(urlStr: string, accessToken: string, timeoutMs = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        timeout: timeoutMs,
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const code = res.statusCode ?? 0;
          if (code >= 200 && code < 300) {
            try {
              resolve(JSON.parse(text) as T);
            } catch (e) {
              reject(e);
            }
          } else {
            reject(new Error(`userinfo_http_${code}: ${text.slice(0, 160)}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("userinfo_timeout")));
    req.on("error", reject);
    req.end();
  });
}

export async function refreshGoogleAccessToken(refreshToken: string): Promise<OAuthTokenResponse> {
  const res = await postForm<{
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  }>(GOOGLE_OAUTH_TOKEN_URL, {
    client_id: GOOGLE_OAUTH_CLIENT_ID,
    client_secret: GOOGLE_OAUTH_CLIENT_SECRET,
    refresh_token: refreshToken.trim(),
    grant_type: "refresh_token"
  });
  if (!res.access_token) {
    throw new Error("missing_access_token_in_refresh_response");
  }
  const expiresIn = typeof res.expires_in === "number" && res.expires_in > 0 ? res.expires_in : 3600;
  return {
    accessToken: res.access_token,
    refreshToken: res.refresh_token?.trim() || refreshToken.trim(),
    expiryTimestamp: Math.floor(Date.now() / 1000) + expiresIn
  };
}

export async function fetchGoogleUserProfile(accessToken: string): Promise<GoogleUserProfile> {
  const info = await getJson<{ email?: string; name?: string }>(GOOGLE_USERINFO_URL, accessToken);
  const email = info.email?.trim();
  if (!email) {
    throw new Error("google_userinfo_missing_email");
  }
  return { email, name: info.name?.trim() || undefined };
}

export async function authorizeWithGoogleLoopback(
  isZh: boolean
): Promise<OAuthTokenResponse & GoogleUserProfile> {
  const state = randomUUID();
  let callbackServer: http.Server | undefined;
  let resolved = false;

  let settleCode!: (v: { code: string; redirectUri: string }) => void;
  let rejectCode!: (e: Error) => void;
  const codePromise = new Promise<{ code: string; redirectUri: string }>((res, rej) => {
    settleCode = res;
    rejectCode = rej;
  });

  const port = await new Promise<number>((resolveSetup, rejectSetup) => {
    callbackServer = http.createServer((req, res) => {
      try {
        const addr = callbackServer?.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : 0;
        const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);
        const code = reqUrl.searchParams.get("code");
        const returnedState = reqUrl.searchParams.get("state");
        const err = reqUrl.searchParams.get("error");

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        if (err) {
          res.end(`<html><body><h3>Authorization Failed: ${err}</h3></body></html>`);
          if (!resolved) {
            resolved = true;
            rejectCode(new Error(`oauth_denied: ${err}`));
          }
          return;
        }
        if (code && (!returnedState || returnedState === state)) {
          res.end(
            isZh
              ? "<html><body><h3>授权成功，您可以关闭此页面并返回 Antigravity IDE。</h3></body></html>"
              : "<html><body><h3>Authorized! You may close this tab and return to Antigravity IDE.</h3></body></html>"
          );
          if (!resolved) {
            resolved = true;
            settleCode({ code, redirectUri: `http://127.0.0.1:${boundPort}/oauth-callback` });
          }
          return;
        }
        res.end("<html><body><p>Waiting for callback...</p></body></html>");
      } catch (e) {
        if (!resolved) {
          resolved = true;
          rejectCode(e instanceof Error ? e : new Error(String(e)));
        }
      }
    });

    callbackServer.on("error", rejectSetup);
    callbackServer.listen(0, "127.0.0.1", () => {
      const addr = callbackServer!.address();
      if (!addr || typeof addr === "string") {
        rejectSetup(new Error("failed_to_bind_loopback_port"));
        return;
      }
      resolveSetup(addr.port);
    });
  });

  const redirectUri = `http://127.0.0.1:${port}/oauth-callback`;
  const authUrl = new URL(GOOGLE_OAUTH_AUTH_URL);
  authUrl.searchParams.set("client_id", GOOGLE_OAUTH_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", GOOGLE_OAUTH_SCOPES);
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent");
  authUrl.searchParams.set("state", state);

  await vscode.env.openExternal(vscode.Uri.parse(authUrl.toString()));

  // Offer manual callback URL / code paste fallback after 8s if loopback is unreachable (e.g. remote/WSL)
  const fallbackTimer = setTimeout(async () => {
    if (resolved) return;
    const btn = isZh ? "手动粘贴回调链接" : "Paste Callback URL";
    const picked = await vscode.window.showInformationMessage(
      isZh
        ? "已在浏览器打开 Google 授权页。若浏览器无法跳回本机，可复制回调地址手动粘贴。"
        : "Browser opened for Google sign-in. If loopback fails, paste the redirect URL manually.",
      btn
    );
    if (picked === btn && !resolved) {
      const input = await vscode.window.showInputBox({
        prompt: isZh ? "粘贴完整回调 URL 或 authorization code" : "Paste redirect URL or authorization code",
        ignoreFocusOut: true
      });
      if (input && !resolved) {
        let code = input.trim();
        try {
          if (code.includes("code=")) {
            code = new URL(code).searchParams.get("code") || code;
          }
        } catch {
          // treat input as raw code
        }
        if (code) {
          resolved = true;
          callbackServer?.close();
          settleCode({ code, redirectUri });
        }
      }
    }
  }, 8_000);

  try {
    const { code, redirectUri: finalRedirect } = await Promise.race([
      codePromise,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("oauth_timeout")), 180_000)
      )
    ]);

    const tokenRes = await postForm<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    }>(GOOGLE_OAUTH_TOKEN_URL, {
      client_id: GOOGLE_OAUTH_CLIENT_ID,
      client_secret: GOOGLE_OAUTH_CLIENT_SECRET,
      code,
      redirect_uri: finalRedirect,
      grant_type: "authorization_code"
    });

    if (!tokenRes.access_token || !tokenRes.refresh_token) {
      throw new Error("oauth_exchange_missing_tokens");
    }

    const expiresIn =
      typeof tokenRes.expires_in === "number" && tokenRes.expires_in > 0 ? tokenRes.expires_in : 3600;
    const profile = await fetchGoogleUserProfile(tokenRes.access_token);
    return {
      accessToken: tokenRes.access_token,
      refreshToken: tokenRes.refresh_token,
      expiryTimestamp: Math.floor(Date.now() / 1000) + expiresIn,
      ...profile
    };
  } finally {
    clearTimeout(fallbackTimer);
    try {
      callbackServer?.close();
    } catch {
      // ignore
    }
  }
}
