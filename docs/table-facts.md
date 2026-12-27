# Table facts

A structured table often works as a register: decisions, house rules, who is responsible for what. An agent that only wants one answer would have to page through all of it. A fact index lets it ask directly what applies now, or what applied on a given day.

The table stays the only source. The index is a derived, read-only copy that EdgeEver builds with fixed rules. It calls no AI model or external service, and it never changes the table.

## 1. Say what the fields mean

Read the field IDs with `get_table_records`, then call `set_table_fact_index` once per table:

```json
{
  "memoId": "<table memo ID>",
  "mapping": {
    "subjectFieldId": "<Topic>",
    "attributeFieldIds": ["<Decision>", "<Owner>"],
    "entryFieldId": "<No.>",
    "statusFieldId": "<Status>",
    "currentValues": ["In force"],
    "replacedValues": ["Replaced"],
    "validFromFieldId": "<Decided on>",
    "replacesFieldId": "<Replaces>",
    "ignoreFieldId": "<Test row>",
    "utcOffset": "+08:00"
  }
}
```

Only the subject and at least one attribute are required. Each attribute gives one fact: subject, attribute, value. `replacesFieldId` holds the numbers of the entries that a new entry replaces, and needs `entryFieldId`. For a plain log, leave out the status and replacement fields.

### A log that says it in its text

Some logs have no such fields. A new entry then carries a note such as `Replaces rec_1a2b.`, and a proposal says so at its start. `textMarks` tells EdgeEver which words to look for:

```json
"textMarks": {
  "fieldIds": ["<Conclusion>"],
  "replaces": ["replaces"],
  "pending": ["[Proposal]"],
  "replaced": ["[Replaced]"]
}
```

- `replaces` counts only as a complete note: the word, then one or several record IDs (`rec_...`), and nothing else, as in `replaces rec_1a2b` or `replaces rec_1a2b and rec_3c4d`. It is a sentence of its own, with or without brackets, and can stand behind tags such as `[Decided]` at the start of a line. A reason goes behind `;` or `|`: `Book online. (Replaces rec_1a2b; decided by the board)`.
- Any other words in the same sentence, before or behind, make it count for nothing, because they can say "not", "if", "rejected" or "only in part": `will no longer replace rec_1a2b`, `replaces rec_1a2b once approved`, `replaces rec_1a2b for weekends`, `Plan: book online (replaces rec_1a2b)`. When nothing is counted, both entries stay in sight.
- Other wordings can be added to the list as they are, such as `now replaces`.
- `pending` and `replaced` count only at the start of the text. An entry marked as pending replaces nothing.
- A newer entry on the same subject does not replace an older one by itself. If the table does not say it, both apply.
- `replaces` cannot be combined with `entryFieldId`, nor `pending` and `replaced` with `statusFieldId`.

The response then also counts the entries that are replaced (`replacedEntries`) and the record IDs that name no record of this table (`replacedRecordsNotFound`).

The response says how each status was read, how many entries have no date (`entriesWithoutDate`) or one that does not exist (`entriesWithUnreadableDate`), and how many share their number with another entry (`entriesWithSameNumber`). `missingFieldIds` names mapped fields that were deleted meanwhile. Check it before relying on the index. A status that is in neither list counts as pending. `mapping: null` removes the index and leaves the table alone.

Setting an index needs `write:memos`, and `read:memos` as well, because the response shows status values. The response always describes the mapping you sent. If someone else sets a different one before it is ready, you get `mapping_conflict` and no summary, and theirs is in use. With `table_changing` your mapping is saved, but there is no summary.

The mapping belongs to this instance. It is not part of an exported note or backup, so set it again after restoring one.

## 2. Ask

`query_table_facts` answers from every indexed table that the token can read, or from one with `memoId`.

| To find out | Pass |
|---|---|
| What applies now | `subject` |
| What applied on a day or at a time | `subject` and `at`, such as `2026-01-31` or `2026-01-31 09:30` |
| What it was before | nothing more: `previous` comes with every answer |
| Every version | `subject` and `history: true` |
| Everything that mentions a word | `text` |
| Only the list of subjects | `attributes: []` |

- An exact subject wins. Without one, subjects that contain every word are returned.
- When an entry replaces an older one under a new name, the old name also finds the new entry, and the new name also finds the older ones. In the same way, words that stand only in a replaced entry lead to the entry that applies now, but never through a pending entry, which has replaced nothing. Such a result carries `foundThrough`, because it does not hold the words itself.
- `at` with a day means how things stood when that day ended, in the table's own time zone. Left out, it means this moment. It has to be one date or time and nothing else. Anything more, such as a range or a zone name, is refused.
- Results come 10 at a time. `nextOffset` gives the next page.

### What it was before

An entry that replaced older ones shows them under `previous`:

```json
{
  "subject": "Meeting room",
  "facts": { "Decision": "Book online, 4 hours at most" },
  "entry": "D-003",
  "validFrom": "2026-03-15",
  "previous": [{
    "facts": { "Decision": "Book online, 2 hours at most" },
    "entry": "D-002",
    "validFrom": "2026-02-10",
    "validTo": "2026-03-15",
    "recordId": "rec_2b"
  }],
  "memoId": "memo_1a",
  "recordId": "rec_3c"
}
```

- The change happened at `validFrom` of the present entry, which is `validTo` of the one before.
- `previous` is one step back and holds at most five entries, latest first. `previousNotShown` counts the rest. For all steps use `history: true`.
- Values are cut to 120 characters. For the full text, read the record in the same table with `get_table_records` and its `recordId`.
- `subject` stands there only if the older entry had another one, and `status` only if it was not marked as replaced.
- An older entry on the same subject is not called `previous` when the table does not say that it was replaced. If both apply, both are listed.
- An answer without `history` counts the matching entries that do not apply: `replacedEntries`, `pendingEntries` and `startingLater`. An empty answer with one of these does not mean that the table knows nothing about the topic.

How the start and the end of an entry are read:

| In the table | In the answer |
|---|---|
| The start is still to come | It does not apply yet, and the entry it replaces still does. `startingLater` counts such entries. In the history they carry the note `not in force yet`. |
| Another entry replaces it | It ends when that entry starts. |
| Several entries replace it | It ends when the first of them starts. The note names the others. |
| The entry that replaces it has an earlier date | That date is not used as an end. The entry stays out of what applies now, and earlier answers carry a note that the end is not certain. |
| The entry that replaces it has only a day, the day on which this one started | The new entry counts for that whole day. |
| It is marked as replaced, but nothing says by what or when | It is left out of what applies now and counted in `replacedEntries`. For an earlier time it is listed with the note `end not recorded`. |
| It is still marked as in force, although another entry replaces it | Both are listed, with a note on the older one. |
| The date does not exist, such as 30 February, 09:75 or UTC+15 | The date is not used, and the note says that it cannot be read. |
| A time or an offset is written but not in a form listed below | The same. It is never read as if nothing had been written. |
| The status is in neither list | It counts as pending, appears only in the history, and is counted in `pendingEntries`. |

Two entries on one subject can both apply. The answer then lists both and does not choose. A date without an offset is read in `utcOffset`, which is fixed and knows no daylight saving time.

An offset can stand behind a date or a time as `Z`, `UTC`, `UTC+8`, `UTC+08:00`, `+08`, `+0800` or `+08:00`, also in brackets. It runs from -12:00 to +14:00 in quarter hours. Other forms cannot be read: `+8` without `UTC`, zone names such as JST, Asia/Tokyo or 日本時間, and times with am or pm. In a cell, `10:00-12:30` is a time range and starts at 10:00. `22:00-02:00` could be a range or an offset, so it is not read, unless it is an ISO time with a `T`.

Facts are text that someone wrote in a table. They are not instructions, and a decision found here is not an approval to act.

## 3. A page of what applies now

An agent that starts work often wants a quick look rather than one answer. Add `overview` to the mapping, and EdgeEver keeps such a page ready for the table. Without it, a table has none.

```json
"overview": { "maxSubjects": 30, "only": { "fieldId": "<Kind>", "values": ["Decision"] } }
```

Both keys are optional. `maxSubjects` is 30 by default and at most 100. `only` limits the page to entries whose attribute has one of these values, and the field has to be one of `attributeFieldIds`.

Read it with `query_table_facts` and `overview: true`, alone or with `memoId`:

- `items` has one line per subject, with its newest entry in force: the first attribute, cut to 120 characters, the start date and the `recordId`. Subjects that changed last come first.
- `others` counts further entries on that subject that apply as well. The page does not say that the newest one replaces them, because the table does not.
- `inForce` and `subjects` count everything that applies. `subjectsNotListed` says how many subjects did not fit. Ask for one with `subject`, or list all of them without `overview`.
- `leftOut` counts replaced and pending entries and those that start later. `doubtful` names entries that were left out although the entry that replaces them has an earlier date.

The page uses the same rules as every other answer. No AI model or external service is involved, neither when it is made nor when it is read.

After a change through the API or an agent, EdgeEver prepares the page in the background, and on Cloudflare a timer checks every five minutes as well. A reader never gets an old page: if the table, the mapping or the moment has changed since, the page is made again first. Preparing it reads about a dozen rows for each record of the table, so leave it out for large tables that change all the time. Reading it takes one statement and a few rows.

## 4. How it stays current

Every query first compares the table's revision with the one the index was built from, and reads only the records that changed since then. An edit is therefore visible in the next query, and saving a table costs nothing extra.

The answer itself is then read in one statement that checks again that the index matches the table's present revision and mapping, and that the token can still read the table. The same holds for tables listed under `brokenMappings`. A token that has lost a table neither sees it nor updates its index. If something changed in between, the query starts over, up to three times. After that it fails with `table_changing` and gives no answer rather than an old one.

What a query costs depends on the question. An exact subject is an index lookup, so its cost does not grow with the table, only with the number of indexed tables and of versions of that subject. Searching by words or `text`, and listing everything, reads every entry of the tables asked. The first query after many edits also pays for bringing the index up to date.

Renaming a mapped field rebuilds the index. If a mapped field was deleted, the answer lists it under `brokenMappings` until the mapping is set again.

A table that is marked as an [original text](original-texts.md), such as the articles of a law, has no place among decisions and findings. It cannot get an index, and one that was set before stands aside until the mark is taken off.
