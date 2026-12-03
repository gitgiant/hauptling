// Hauptling context guard for pi workers: a tool result over its character budget reaches the model as its head and
// tail with a note to read a range instead. Loaded before hauptling.mjs, so injected mail is never cut.
import { guardContent, guardMaxFor } from './worker.mjs';

export default function contextGuard(pi) {
  pi.on('tool_result', async (event, ctx) => {
    const content = guardContent(event.content, guardMaxFor(event.toolName, event.input, ctx?.cwd));
    return content ? { content } : undefined;
  });
}
