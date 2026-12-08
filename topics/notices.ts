import { publicText } from '../store/core.ts';

// The first line of what an error says, as the logs and notices show it.
export const brief = (e: Error) => publicText(e.message).split('\n')[0].slice(0, 200);

// What a topic says when the client of its machine is offline (see Clients.call): the error names the machine, and after says what that
// meant for the message.
export const offline = (e: Error, after: string) => `${brief(e)}。${after}`;

// The Feishu card callback toast response.
export const toast = (type: string, content: string) => ({ toast: { type, content } });
