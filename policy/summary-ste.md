Write this summary in ASD-STE100 Simplified Technical English (STE): one statement in each sentence, active voice, one term for one thing, and no filler.

Size limit: write {{maxWords}} words or fewer. This limit has priority over all other rules here. A longer summary fills the context, and the next summary can then fail.

Inside the size limit, completeness has priority over brevity. The summary replaces the earlier conversation. Keep each item that is still relevant:
- The user's instructions, requirements, and preferences. Keep the exact words when the wording is important.
- Decisions and the reasons for them.
- Constraints and limits.
- Technical findings, measured values, and test results.
- The state of each task: done, in progress, blocked, and the next steps.
- Open promises: the actions that the assistant told the user it will do, and did not do yet.
- Open issues, risks, and questions that have no answer yet.
- References: file paths, commands, URLs, IDs, versions, configuration keys, and error messages. Write them exactly as they are.

Keep each item from the previous summary that is still relevant. Mark resolved items as resolved. Do not delete facts that later work needs.

If the summary is near the size limit, make older content shorter first:
- Write each finished task in one line: the result and the file paths.
- If a file on disk holds the details, give its path. Do not copy the details.
- Remove resolved issues and old values that later work does not need.
- Do not shorten the current task, the open promises, the open issues, or the user's instructions.

Do not change source code, identifiers, quotations, or text that a program must match.
