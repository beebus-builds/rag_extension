/** Scripted "DeepSeek" replies for the local mock chat page used by tests. */
export function mockReplyFor(prompt) {
  const raw = String(prompt);
  const fence = '```';

  // Agent-mode test hooks: the first message asks for a tool call, the follow-up
  // (which contains the tool result) gets the final answer.
  if (raw.includes('[tool result read_file')) {
    return { reply: 'AGENT-TEST-DONE — I read the file with the read_file tool.', think: 'The tool result arrived; give the final answer.' };
  }
  if (raw.includes('AGENT-TEST')) {
    const reply =
      `Let me read that file first.\n\n` +
      `${fence}tool\n{"tool": "read_file", "path": "src/app.js"}\n${fence}`;
    return { reply, think: 'The user wants me to inspect src/app.js, so I will call the read_file tool.' };
  }
  if (raw.includes('[tool result write_file')) {
    return { reply: 'AGENT-WRITE-DONE — I created the file with the write_file tool.', think: 'The write_file result arrived; give the final answer.' };
  }
  if (raw.includes('AGENT-WRITE')) {
    const reply =
      `I will create the file directly.\n\n` +
      `${fence}tool\n{"tool": "write_file", "path": "agent-made.txt", "content": "hello from the agent\\n"}\n${fence}`;
    return { reply, think: 'The user asked me to write a file, so I will call write_file.' };
  }

  const m = raw.match(/^MOCK-EDIT[ \t]+(\S+)[ \t]*::[ \t]*(.+)$/m);
  const rel = m ? m[1] : 'mock-created.txt';
  const content = m ? m[2].trim() : 'Hello from mock DeepSeek!';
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