// Hauptling context guard for pi workers: a tool result over GUARD_MAX characters reaches the model as its head and
// tail with a note to read a range instead. Loaded before hauptling.mjs, so injected mail is never cut.
import { guardContent } from './worker.mjs';

export default function contextGuard(pi) {
  pi.on('tool_result', async (event) => {
    const content = guardContent(event.content);
    return content ? { content } : undefined;
  });
}
