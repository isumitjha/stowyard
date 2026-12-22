// The only stylesheet, served by this server: no third-party scripts, styles or fonts.

export const STYLE = `:root {
  color-scheme: light dark;
  --bg: #f5f5f2; --fg: #1c1f22; --muted: #5f666d; --line: #dcdcd6; --card: #ffffff;
  --accent: #1d5fa8; --accent-fg: #fff; --soft: #ecece7; --ok: #23753a; --warn: #9a5b06; --bad: #a3322b;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131518; --fg: #e6e8ea; --muted: #9aa2a9; --line: #2b2f34; --card: #1b1e22;
    --accent: #7db4ef; --accent-fg: #0c1724; --soft: #23272c; --ok: #74c98a; --warn: #e6ae5c; --bad: #ee8f87;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); line-height: 1.5; font-size: 15px; }
a { color: var(--accent); }
header.top { border-bottom: 1px solid var(--line); background: var(--card); }
header.top .bar { max-width: 60rem; margin: 0 auto; padding: .6rem 1rem; display: flex; flex-wrap: wrap; gap: .4rem 1.2rem; align-items: center; }
header.top .brand { font-weight: 700; color: var(--fg); text-decoration: none; font-size: 1.05rem; }
header.top nav { display: flex; gap: 1rem; flex: 1; flex-wrap: wrap; }
header.top nav a { color: var(--muted); text-decoration: none; }
header.top nav a[aria-current] { color: var(--fg); font-weight: 600; }
header.top .who { font-size: .85rem; color: var(--muted); display: flex; gap: .6rem; align-items: center; }
main { max-width: 60rem; margin: 0 auto; padding: 1.2rem 1rem 3rem; }
footer { max-width: 60rem; margin: 0 auto; padding: 1rem; color: var(--muted); font-size: .8rem; }
h1 { font-size: 1.45rem; margin: .2rem 0 .4rem; overflow-wrap: anywhere; }
h2 { font-size: 1.05rem; margin: 1.6rem 0 .6rem; }
p { margin: .4rem 0; }
.muted { color: var(--muted); }
.small { font-size: .85rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: .9rem 1rem; }
.stack > * + * { margin-top: .8rem; }
ul.boxes { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
ul.boxes > li { padding: .75rem 1rem; border-bottom: 1px solid var(--line); display: flex; gap: .4rem 1rem; flex-wrap: wrap; align-items: baseline; }
ul.boxes > li:last-child { border-bottom: 0; }
ul.boxes a.tag { font-weight: 600; color: var(--fg); text-decoration: none; overflow-wrap: anywhere; }
ul.boxes a.tag:hover { text-decoration: underline; }
ul.boxes .desc { flex: 1 1 16rem; color: var(--muted); font-size: .9rem; overflow-wrap: anywhere; }
.badge { display: inline-block; font-size: .72rem; font-weight: 600; border: 1px solid currentColor; border-radius: 999px; padding: 0 .5rem; line-height: 1.6; white-space: nowrap; color: var(--muted); }
.badge.active { color: var(--ok); } .badge.unreleased { color: var(--warn); } .badge.revoked { color: var(--bad); }
pre.copy { background: var(--soft); border-radius: 8px; padding: .7rem .8rem; margin: .4rem 0; overflow-x: auto; user-select: all; -webkit-user-select: all; cursor: text; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .86rem; }
.prose { white-space: pre-wrap; overflow-wrap: anywhere; }
.table { width: 100%; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: .88rem; }
th, td { text-align: left; padding: .4rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 600; font-size: .78rem; text-transform: uppercase; letter-spacing: .03em; }
td.sum { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .78rem; overflow-wrap: anywhere; max-width: 16rem; }
.version-head { display: flex; flex-wrap: wrap; gap: .4rem .8rem; align-items: center; }
.version-head h3 { margin: 0; font-size: 1rem; }
.actions { display: flex; gap: .5rem; flex-wrap: wrap; margin-left: auto; }
form.inline { display: inline; margin: 0; }
label { display: block; font-size: .85rem; font-weight: 600; margin: .6rem 0 .2rem; }
input[type=text], input[type=password], input[type=number], input[type=search], select {
  width: 100%; max-width: 28rem; padding: .45rem .55rem; border: 1px solid var(--line); border-radius: 7px;
  background: var(--bg); color: var(--fg); font: inherit;
}
button, .button {
  display: inline-block; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-fg);
  border-radius: 7px; padding: .4rem .85rem; font: inherit; font-size: .9rem; cursor: pointer; text-decoration: none;
}
button.secondary { background: transparent; color: var(--accent); }
button.danger { background: transparent; border-color: var(--bad); color: var(--bad); }
form.search { display: flex; gap: .5rem; margin: .6rem 0 1rem; }
form.search input { flex: 1; max-width: none; }
.notice { border-left: 3px solid var(--accent); background: var(--card); padding: .6rem .8rem; border-radius: 0 8px 8px 0; margin: .8rem 0; }
.notice.error { border-left-color: var(--bad); }
.secret { font-size: 1rem; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (max-width: 40rem) {
  body { font-size: 14px; }
  th.wide, td.wide { display: none; }
  .actions { margin-left: 0; }
}
`;
