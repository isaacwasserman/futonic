const escapeHtml = (value: string) =>
	value.replace(
		/[&<>"']/g,
		(c) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				c
			] as string,
	);

const page = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;line-height:1.5}
code{word-break:break-all}.actions{display:flex;gap:.5rem;margin-top:1.5rem}button{padding:.5rem 1rem;font:inherit;cursor:pointer}</style>
</head><body>${body}</body></html>`;

const html = (status: number, body: string) =>
	new Response(body, {
		status,
		headers: {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"x-frame-options": "DENY",
			"content-security-policy":
				"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
		},
	});

export type ConsentDetails = {
	action: string;
	user: string;
	clientName: string;
	redirectUri: string;
	resources: string[];
	scopes: string[];
};

export function consentPage(details: ConsentDetails): Response {
	const list = (items: string[]) =>
		items.map((item) => `<li><code>${escapeHtml(item)}</code></li>`).join("");
	return html(
		200,
		page(
			"Allow access?",
			`<h1>Allow access?</h1>
<p><strong>${escapeHtml(details.clientName)}</strong> wants to use your account (${escapeHtml(details.user)}).</p>
<p>After you allow it, the app is sent to:<br><code>${escapeHtml(details.redirectUri)}</code></p>
${details.resources.length ? `<p>Access to:</p><ul>${list(details.resources)}</ul>` : ""}
${details.scopes.length ? `<p>Permissions:</p><ul>${list(details.scopes)}</ul>` : ""}
<p>Allow only apps that you started yourself.</p>
<form method="post" action="${escapeHtml(details.action)}" class="actions">
<button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>`,
		),
	);
}

export function errorPage(status: number, message: string): Response {
	return html(
		status,
		page("Error", `<h1>Error</h1><p>${escapeHtml(message)}</p>`),
	);
}
