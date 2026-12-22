/** An error that may be shown to the user. Marked in the message, because it crosses Durable Object RPC. */
export const TOOL_ERR = '[tool] ';
export const rpcFailTool = (m: string): never => { throw new Error(TOOL_ERR + m); };
