// The MCP SDK leaves tool-input size unlimited unless these are set (GHSA-46jr-4wx8-v453).
// The largest tool schema allows a few hundred array elements and object keys.
export const MCP_MAX_TOOL_INPUT_ELEMENTS = 2_000;
// Image bytes never travel through MCP, so requests are text only.
export const MCP_MAX_REQUEST_BYTES = 2 * 1024 * 1024;
