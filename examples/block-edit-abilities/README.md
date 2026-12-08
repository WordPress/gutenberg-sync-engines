# Edit a post from an MCP client

This example lets an agent and a person edit the same paragraph. An agent can also edit a post when nobody has it open. The example plugin registers one WordPress ability, `block-edits/apply-intents`.

To try it, activate this repository’s plugin and the [WordPress MCP Adapter](https://github.com/WordPress/mcp-adapter) on a test site. Copy the `examples/block-edit-abilities` directory to `wp-content/plugins/`, activate **Collaborative Editing via MCP (Example)**, and connect your MCP client as a user who can edit the post or page.

## Read and edit

Call `mcp-adapter-execute-ability` with `ability_name` set to `block-edits/apply-intents`. Start with a draft page that has a Group containing the paragraph “Doors open Friday at noon.” Use that page’s ID and choose a positive client ID for your session.

```json
{ "post_type": "page", "id": 123, "client_id": 83142 }
```

The response contains `baseSeq`, `generation`, and the RTC document. Starting at `document.root`, follow each block’s `children` until `fields.content.text` matches the paragraph. Copy its `syncId`. This ID follows the block if someone moves it.

For a paragraph reading “Doors open Friday at noon.”, send the following parameters to the same ability. Use `generation`, `baseSeq`, and `syncId` from the first response. Keep your client ID and generate a new intent ID.

```json
{
  "post_type": "page",
  "id": 123,
  "client_id": 83142,
  "generation": "g42",
  "intents": [{
    "intentId": "330b4fe0-c22d-46b4-9aa4-a907e8b3c9f6",
    "baseSeq": 0,
    "type": "edit_text",
    "payload": {
      "syncId": "<paragraph syncId>",
      "field": "content",
      "ops": [{ "retain": 11 }, { "insert": "Saturday" }, { "delete": 6 }]
    }
  }]
}
```

To see a concurrent edit, have another user open the page and insert “now ” after “Doors ” between the two calls. Once their edit has synced, send the second call. The open editor should show “Doors now open Saturday at noon.”

WordPress validates and merges the edits. Check `dispositions` for the result of each edit, in the order you sent them. Each result is `applied`, `escalated`, `voided`, or `unknown` and may include a reason. To retry, resend the original IDs and payloads. Omitting `intents` or sending an empty array reads the current working copy. [Native intent types and payloads](../../src/engines/intent-log/intents.js)

## Saving

An open Gutenberg editor receives accepted edits live. An agent working alone can use the same ability, then save explicitly through the existing WordPress REST route. For a page, read `GET /wp-json/wp/v2/pages/123?context=edit&_fields=collaboration`. Then send a `POST` to `/wp-json/wp/v2/pages/123` with `collaboration.content` as `content` and `collaboration.seq` as `base_seq`. Use `posts` for a post. **This saves the merged body, including other editors’ unsaved body changes.** On a published item, that updates the live content. [RTC external-writer protocol](../../docs/protocol.md#a-writer-that-is-not-an-editor-tab)

## Run the demo

From the repository root, install the npm dependencies and Chromium (`npx playwright install chromium`). Set `WP_URL` to the test site, `AGENT_USER` and `AGENT_APP_PASSWORD` for MCP, and `EDITOR_USER` and `EDITOR_PASSWORD` for a different account that can edit the drafts. Run `node tests/tools/mcp-editor-demo.js`. The demo creates its own drafts and moves them to the Trash when it finishes. It checks all 12 edit types, retries, overlapping edits sent for review, and the two editing scenarios above.
