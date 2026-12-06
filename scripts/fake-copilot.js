#!/usr/bin/env node
/** Stands in for Copilot CLI in the demo and the tests. It reads the prompt after -p and answers by rule. */
const prompt = process.argv[process.argv.indexOf('-p') + 1] ?? '';
const message = /<chat-message[^>]*>\n([\s\S]*?)\n<\/chat-message>/.exec(prompt)?.[1] ?? '';

if (prompt.startsWith('# Sort one chat message')) {
  const about = /order|build|deploy|S-\d+|D-\d+|error|test|branch/i.test(message);
  const intent = !about ? 'none' : /implement|pick up|work on/i.test(message) ? 'ticket' : /error|failing|debug|investigate/i.test(message) ? 'debug' : 'question';
  console.log(JSON.stringify({ projectRelated: about, intent, summary: message.slice(0, 60) }));
} else if (/Take ticket/.test(prompt)) {
  const answered = (prompt.match(/<chat-message /g) ?? []).length > 1;
  console.log(answered
    ? 'Implemented and reviewed.\n[[WATCHER:DONE]]\nPull request opened: https://bitbucket.example/pr/42. Tests and both reviews passed.'
    : 'Plan written and evaluated.\n[[WATCHER:NEEDS_INPUT]]\nS-01234 names no release branch. Which release branch should the change start from?');
} else if (/investigate the problem/i.test(prompt)) {
  console.log('[[WATCHER:DONE]]\nRoot cause (verified): OrderService.total reads a null discount. Evidence: stack trace in build 118. A defect ticket should carry the fix.');
} else {
  console.log('[[WATCHER:DONE]]\nOrders are priced in OrderService.total (order-api/src/main/java/.../OrderService.java).');
}
