/** Runs Node `(req, res)` code (oidc-provider's Koa app) inside a fetch handler. */

import type { IncomingMessage, ServerResponse } from "node:http";
import { toFetchResponse, toReqRes } from "fetch-to-node";

export type NodePair = { req: IncomingMessage; res: ServerResponse };

/**
 * `url` is the request's public URL; `mountPath` is the path that the Node app
 * thinks it is mounted at, so `req.url` is relative to it.
 */
export async function toNode(
	request: Request,
	url: URL,
	mountPath: string,
): Promise<NodePair> {
	const headers = new Headers(request.headers);
	headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
	headers.set("x-forwarded-host", url.host);
	// Koa parses a body only when it has a length, so buffer the (small) body.
	const body =
		request.body && request.method !== "GET" && request.method !== "HEAD"
			? await request.arrayBuffer()
			: undefined;
	if (body) headers.set("content-length", String(body.byteLength));
	const { req, res } = toReqRes(
		new Request(url, { method: request.method, headers, body }),
	);
	// Koa reads `socket.encrypted` before it trusts the forwarded headers.
	Object.defineProperty(req, "socket", {
		value: { encrypted: url.protocol === "https:", remoteAddress: "127.0.0.1" },
		configurable: true,
	});
	(req as IncomingMessage & { originalUrl?: string }).originalUrl =
		url.pathname + url.search;
	req.url = (url.pathname.slice(mountPath.length) || "/") + url.search;
	return { req, res };
}

/** fetch-to-node joins `Set-Cookie` values into one header; send them one by one. */
export async function fromNode(res: ServerResponse): Promise<Response> {
	const response = await toFetchResponse(res);
	const cookies = res.getHeader("set-cookie");
	if (!Array.isArray(cookies)) return response;
	const headers = new Headers(response.headers);
	headers.delete("set-cookie");
	for (const cookie of cookies) headers.append("set-cookie", cookie);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
