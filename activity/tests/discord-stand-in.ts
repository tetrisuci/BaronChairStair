/**
 * Discord's API, for a server started by a test: preloaded, it answers the
 * three calls sign-in makes and refuses any other.
 *
 * It keeps the one rule the two kinds of sign-in differ on. A code issued to a
 * browser (`browser:<id>`) is exchanged only with the redirect it was issued
 * for, and one issued to the embedded SDK (`sdk:<id>`) only with none.
 */

const real = globalThis.fetch;
const redirect = process.env.WEB_SIGN_IN_REDIRECT ?? null;

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  if (url.hostname !== "discord.com") return real(request);

  if (url.pathname === "/api/oauth2/token") {
    const form = new URLSearchParams(await request.text());
    const [kind, id] = (form.get("code") ?? "").split(":");
    const matches = form.get("redirect_uri") === (kind === "browser" ? redirect : null);
    return matches && id
      ? Response.json({ access_token: `access:${id}` })
      : Response.json({ error: "invalid_grant" }, { status: 400 });
  }
  const id = request.headers.get("Authorization")?.replace("Bearer access:", "");
  if (url.pathname === "/api/users/@me") return Response.json({ id, username: id });
  if (url.pathname === "/api/users/@me/guilds") {
    return Response.json([{ id: "stand-in-server", name: "The club" }]);
  }
  throw new Error(`The stand-in for Discord has no ${url.pathname}`);
}

globalThis.fetch = Object.assign(answer, { preconnect: real.preconnect }) as typeof fetch;
