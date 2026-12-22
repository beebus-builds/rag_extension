/** Scripted "DeepSeek" replies for the local mock chat page used by tests. */
export function mockReplyFor(prompt) {
  const m = String(prompt).match(/^MOCK-EDIT[ \t]+(\S+)[ \t]*::[ \t]*(.+)$/m);
  const rel = m ? m[1] : 'mock-created.txt';
  const content = m ? m[2].trim() : 'Hello from mock DeepSeek!';
  const fence = '```';
  const reply =
    `Got it — here is the change.\n\n` +
    `**\`${rel}\`**\n` +
    `${fence}edit path=${rel}\n${content}\n${fence}\n\n` +
    `Applied from the mock DeepSeek page. Tell me if you want another change.`;
  const think = 'The user wants a file change. I will output an edit block with the complete file content.';
  return { reply, think };
}
