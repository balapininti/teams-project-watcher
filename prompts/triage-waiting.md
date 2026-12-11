Job {{jobId}} ({{kind}} {{ticket}}) asked {{from}} a question and is waiting for the reply:

<earlier-message from="{{jobId}}">
{{question}}
</earlier-message>

Add `"answersWaiting"` to your reply. It is `true` when the message to sort is meant for that job: an answer to the question, the details it asked for, a correction, "go ahead", "stop", "never mind". It is `false` only when the message clearly asks for a different piece of work, or asks about something else; then sort it as usual and the job keeps waiting. When you cannot tell, `true`.
