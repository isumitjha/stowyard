import type { Principal } from "./auth.ts";
import { type Html, html } from "./html.ts";
import { formatBytes } from "./text.ts";
import { VERSION } from "./version.ts";

// Server-rendered pages. No scripts: copying a command is one click on a block that selects
// all of its text, and every action is a plain form post.

export interface Viewer {
    principal: Principal;
    csrf: string;
}

export interface BoxView {
    tag: string;
    short_description: string;
    private: boolean;
    latest_version: string | null;
}

export interface ProviderView {
    name: string;
    architecture: string;
    default_architecture: boolean;
    ready: boolean;
    hosted: boolean;
    size: number | null;
    checksum_type: string | null;
    checksum: string | null;
    downloads: number;
}

export interface VersionView {
    version: string;
    status: "unreleased" | "active" | "revoked";
    description: string;
    released_at: string | null;
    providers: ProviderView[];
}

export interface BoxDetail extends BoxView {
    org: string;
    name: string;
    description: string;
    versions: VersionView[];
}

const who = (p: Principal) =>
    p.kind === "token"
        ? `${p.name} (${p.scope}${p.orgId === null ? "" : ", one organisation"})`
        : null;

const isAdmin = (p: Principal) => p.kind === "token" && p.scope === "admin";

function layout(title: string, viewer: Viewer, current: string, body: Html): string {
    const p = viewer.principal;
    return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · stowyard</title>
<link rel="stylesheet" href="/static/style.css">
</head>
<body>
<header class="top"><div class="bar">
<a class="brand" href="/">stowyard</a>
<nav>
<a href="/"${current === "boxes" ? html` aria-current="page"` : ""}>Boxes</a>
${isAdmin(p) ? html`<a href="/tokens"${current === "tokens" ? html` aria-current="page"` : ""}>Tokens</a>` : ""}
</nav>
<div class="who">${
        p.kind === "token"
            ? html`<span>${who(p)}</span><form class="inline" method="post" action="/logout"><input type="hidden" name="_csrf" value="${viewer.csrf}"><button class="secondary" type="submit">Sign out</button></form>`
            : html`<a href="/login">Sign in</a>`
    }</div>
</div></header>
<main>${body}</main>
<footer>stowyard ${VERSION} · <a href="/openapi.json">API</a> · works with the Vagrant CLI</footer>
</body>
</html>
`.value;
}

function boxList(boxes: BoxView[]): Html {
    if (boxes.length === 0) return html`<p class="muted">No boxes to show.</p>`;
    return html`<ul class="boxes">${boxes.map(
        (b) => html`<li>
<a class="tag" href="/${b.tag}">${b.tag}</a>
${b.private ? html`<span class="badge">private</span>` : ""}
<span class="desc">${b.short_description}</span>
<span class="small muted">${b.latest_version ? html`v${b.latest_version}` : "no release yet"}</span>
</li>`,
    )}</ul>`;
}

export function homePage(viewer: Viewer, boxes: BoxView[], q: string, signedIn: boolean): string {
    return layout(
        "Boxes",
        viewer,
        "boxes",
        html`<h1>Boxes</h1>
<form class="search" method="get" action="/"><input type="search" name="q" value="${q}" placeholder="Search by name or description" aria-label="Search boxes"><button type="submit">Search</button></form>
${boxList(boxes)}
${signedIn ? "" : html`<p class="small muted">Private boxes appear after you <a href="/login">sign in with a token</a>.</p>`}`,
    );
}

export function orgPage(
    viewer: Viewer,
    org: string,
    description: string,
    boxes: BoxView[],
): string {
    return layout(
        org,
        viewer,
        "boxes",
        html`<h1>${org}</h1>${description ? html`<p class="prose muted">${description}</p>` : ""}${boxList(boxes)}`,
    );
}

function providerRows(providers: ProviderView[]): Html {
    return html`<div class="table"><table>
<thead><tr><th>Provider</th><th>Architecture</th><th>Size</th><th class="wide">Checksum</th><th class="wide">Downloads</th></tr></thead>
<tbody>${providers.map(
        (p) => html`<tr>
<td>${p.name}</td>
<td>${p.architecture}${p.default_architecture ? html` <span class="badge">default</span>` : ""}</td>
<td>${p.ready ? (p.size === null ? (p.hosted ? "" : "external") : formatBytes(p.size)) : html`<span class="muted">waiting for upload</span>`}</td>
<td class="sum wide">${p.checksum ? `${p.checksum_type}:${p.checksum}` : ""}</td>
<td class="wide">${p.downloads}</td>
</tr>`,
    )}</tbody></table></div>`;
}

export function boxPage(
    viewer: Viewer,
    box: BoxDetail,
    serverUrl: string,
    canRelease: boolean,
    notice: string | null,
): string {
    const action = (op: string, label: string, version: string, style: string) =>
        html`<form class="inline" method="post" action="/do">
<input type="hidden" name="_csrf" value="${viewer.csrf}">
<input type="hidden" name="_op" value="${op}">
<input type="hidden" name="_back" value="/${box.tag}">
<input type="hidden" name="org" value="${box.org}">
<input type="hidden" name="box" value="${box.name}">
<input type="hidden" name="version" value="${version}">
<button class="${style}" type="submit">${label}</button></form>`;
    return layout(
        box.tag,
        viewer,
        "boxes",
        html`${notice ? html`<p class="notice">${notice}</p>` : ""}
<h1>${box.tag} ${box.private ? html`<span class="badge">private</span>` : ""}</h1>
${box.short_description ? html`<p class="muted">${box.short_description}</p>` : ""}
<section class="card stack">
<h2 style="margin-top:0">Add this box</h2>
<p class="small muted">Point the Vagrant CLI at this server once (in your shell profile), then add the box. Click a block to select it.</p>
<pre class="copy"><code>export VAGRANT_SERVER_URL=${serverUrl}
vagrant box add ${box.tag}</code></pre>
<p class="small muted">Or in a Vagrantfile:</p>
<pre class="copy"><code>config.vm.box = "${box.tag}"</code></pre>
${box.private ? html`<p class="small muted">This box is private: set <code>VAGRANT_CLOUD_TOKEN</code> to a token with read access first, or run <code>vagrant cloud auth login --token TOKEN</code>.</p>` : ""}
</section>
${box.description ? html`<h2>About</h2><div class="card prose">${box.description}</div>` : ""}
<h2>Versions</h2>
${
    box.versions.length === 0
        ? html`<p class="muted">No released versions yet.</p>`
        : box.versions.map(
              (v) => html`<section class="card stack" id="v${v.version}">
<div class="version-head"><h3>${v.version}</h3><span class="badge ${v.status}">${v.status}</span>
${v.released_at ? html`<span class="small muted">released ${v.released_at.slice(0, 10)}</span>` : ""}
${
    canRelease
        ? html`<div class="actions">${
              v.status === "active"
                  ? action("revokeVersion", "Revoke", v.version, "danger")
                  : action("releaseVersion", "Release", v.version, "secondary")
          }</div>`
        : ""
}</div>
${v.description ? html`<p class="prose small">${v.description}</p>` : ""}
${v.providers.length ? providerRows(v.providers) : html`<p class="small muted">No providers yet.</p>`}
</section>`,
          )
}`,
    );
}

export function loginPage(viewer: Viewer, error: string | null): string {
    return layout(
        "Sign in",
        viewer,
        "",
        html`<h1>Sign in</h1>
${error ? html`<p class="notice error">${error}</p>` : ""}
<form method="post" action="/login" class="card">
<input type="hidden" name="_csrf" value="${viewer.csrf}">
<label for="token">Token</label>
<input id="token" type="password" name="token" autocomplete="off" required>
<p class="small muted">A token from your stowyard admin. Read tokens show private boxes; upload tokens can release and revoke versions; admin tokens manage tokens.</p>
<button type="submit">Sign in</button>
</form>`,
    );
}

export interface TokenView {
    id: number;
    name: string;
    hint: string;
    scope: string;
    org: string | null;
    created_at: string | null;
    expires_at: string | null;
    last_used_at: string | null;
    revoked_at: string | null;
}

export function tokensPage(
    viewer: Viewer,
    tokens: TokenView[],
    orgs: string[],
    created: { name: string; secret: string } | null,
    error: string | null,
): string {
    const day = (s: string | null) => (s ? s.slice(0, 10) : "");
    return layout(
        "Tokens",
        viewer,
        "tokens",
        html`<h1>Tokens</h1>
${error ? html`<p class="notice error">${error}</p>` : ""}
${
    created
        ? html`<section class="notice"><p>Token <strong>${created.name}</strong> created. Copy it now: it is not shown again.</p>
<pre class="copy secret"><code>${created.secret}</code></pre></section>`
        : ""
}
<div class="table card"><table>
<thead><tr><th>Name</th><th>Scope</th><th>Organisation</th><th class="wide">Token</th><th class="wide">Last used</th><th>Status</th><th></th></tr></thead>
<tbody>${tokens.map(
            (t) => html`<tr>
<td>${t.name}</td><td>${t.scope}</td><td>${t.org ?? "all"}</td>
<td class="wide"><code>${t.hint}</code></td><td class="wide">${day(t.last_used_at) || "never"}</td>
<td>${t.revoked_at ? html`<span class="badge revoked">revoked</span>` : t.expires_at && t.expires_at < new Date().toISOString() ? html`<span class="badge">expired</span>` : html`<span class="badge active">active</span>${t.expires_at ? html` <span class="small muted">until ${day(t.expires_at)}</span>` : ""}`}</td>
<td>${
                t.revoked_at
                    ? ""
                    : html`<form class="inline" method="post" action="/do">
<input type="hidden" name="_csrf" value="${viewer.csrf}"><input type="hidden" name="_op" value="revokeToken">
<input type="hidden" name="_back" value="/tokens"><input type="hidden" name="id" value="${t.id}">
<button class="danger" type="submit">Revoke</button></form>`
            }</td>
</tr>`,
        )}</tbody></table></div>
<h2>New token</h2>
<form method="post" action="/tokens" class="card">
<input type="hidden" name="_csrf" value="${viewer.csrf}">
<label for="name">Name</label><input id="name" type="text" name="name" required maxlength="100" placeholder="ci-uploads">
<label for="scope">Scope</label>
<select id="scope" name="scope"><option value="read">read: download private boxes</option><option value="upload">upload: also create versions and upload files</option><option value="admin">admin: also manage boxes and tokens</option></select>
<label for="org">Organisation</label>
<select id="org" name="org">${viewer.principal.kind === "token" && viewer.principal.orgId !== null ? "" : html`<option value="">all organisations</option>`}${orgs.map((o) => html`<option value="${o}">${o}</option>`)}</select>
<label for="days">Expires after (days, optional)</label><input id="days" type="number" name="expires_in_days" min="1" max="3650">
<p><button type="submit">Create token</button></p>
</form>`,
    );
}

export function errorPage(viewer: Viewer, status: number, message: string): string {
    return layout(
        status === 404 ? "Not found" : "Error",
        viewer,
        "",
        html`<h1>${status === 404 ? "Not found" : "Something went wrong"}</h1><p>${message}</p><p><a href="/">Back to boxes</a></p>`,
    );
}
