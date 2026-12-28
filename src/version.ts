import packageJson from "../package.json" with { type: "json" };

/** Single source: package.json, for `--version` and the MCP server. */
export const VERSION = packageJson.version;
