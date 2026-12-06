# FAQ

## Do I need a token?

No, for documentation: `https://mcp.kofra.app/docs` is anonymous. Workspace tools on `/mcp` need a scoped Kofra API token from the Kofra console, sent as a bearer.

## Where does my token go?

The Worker forwards the bearer only to `api.kofra.app`.

## Why does my browser request get 403?

Browser requests must come from an exact allow-listed origin (`https://kofra.app`, `www.`, `console.` or `mcp.` on https, default port). Non-browser clients send no `Origin` and are not affected.
