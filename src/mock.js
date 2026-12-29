/** Scripted "DeepSeek" replies for the local mock chat page used by tests. */
export function mockReplyFor(prompt) {
  const raw = String(prompt);
  const m = raw.match(/^MOCK-EDIT[ \t]+(\S+)[ \t]*::[ \t]*(.+)$/m);
  const rel = m ? m[1] : 'mock-created.txt';
  const content = m ? m[2].trim() : 'Hello from mock DeepSeek!';
  const fence = '```';
  // Test hook: report how many full project file contents arrived in the prompt
  // so end-to-end tests can verify the IDE really sent the code, not just names.
  const ctx = raw.match(/Project files \(full contents of (\d+) text files/);
  const ctxNote = ctx ? `\n\n_Mock context check: received full contents of ${ctx[1]} project files._` : '';
  const reply =
    `Got it — here is the change.\n\n` +
    `**\`${rel}\`**\n` +
    `${fence}edit path=${rel}\n${content}\n${fence}\n\n` +
    `Applied from the mock DeepSeek page. Tell me if you want another change.` + ctxNote;
  const think = 'The user wants a file change. I will output an edit block with the complete file content.';
  return { reply, think };
}
