# Original texts

Some notes are sources: laws, contracts, official letters, minutes of a recording. Their wording counts, so nothing should rewrite them, and a summary should never be taken for them. Mark such notes as original texts, and EdgeEver keeps them apart from what agents write themselves.

## 1. Mark

- A notebook: open its menu and choose **Keep as original text**. Everything in it and below it is then an original, including what is added later. The tree shows a lock.
- A single note: right-click it in the note list and choose the same.
- An agent can mark with `mark_original_texts` when you ask it to. Only a person can take a mark off, in the same menu.

There are no exceptions inside a marked notebook. Keep drafts and summaries in another one.

A mark changes nothing in the text. It travels with JSON backups, and restoring an older backup does not take one off. Markdown exports do not hold it.

## 2. What agents can still do

An agent is whoever calls the MCP tools or uses an API token. That includes the built-in assistant and the agents that the desktop app starts with your sign-in.

| Agents can | Agents cannot (`original_text`, 403) |
|---|---|
| Read, search and quote originals | Change the text, or restore an earlier version of it |
| Add notes and files | Replace or delete files |
| Change titles and tags | Move them out of the marked notebook |
| Bring them back from the trash | Merge or trash them, or empty a trash that holds one |

The check is part of the transaction that writes. A mark that was set a moment before counts, and a request that touches one original among several notes changes none of them.

People can do all of this on the site as before. The protection is against agents that tidy up, not against you. If you want a law to stay as it is, do not edit it either.

Two limits:

- An instance without sign-in cannot tell people and agents apart on its web API. There, only the MCP tools and the assistant are held back.
- Agents that can write in a notebook can add to it, so a marked notebook is not proof that everything in it is genuine. Check where a text came from before you rely on it.

A long text that an agent adds in several steps has to be complete before it goes into a marked notebook. It can be written elsewhere and then moved in.

A table in a marked notebook cannot be written by agents either. An agent therefore cannot mark a table that has a [fact index](table-facts.md), or a notebook that holds one (`fact_index_in_use`), because agents keep records in it.

## 3. Kept apart from what was decided or learned

The fact index and its overviews hold decisions and findings. Originals never enter them: `set_table_fact_index` refuses a table that is an original, and an index that was set before the mark stands aside until the mark is taken off.

`get_memo` returns `isOriginal: true` for an original.

## 4. Find and quote

`find_original_passages` searches originals only and says where each passage stands:

```json
{ "query": "fire compartment 1000" }
```

```json
{
  "passages": [
    {
      "memoId": "memo_…",
      "title": "Building regulation",
      "revision": 3,
      "page": 12,
      "paragraph": 48,
      "section": "Article 2",
      "text": "Floors of more than 1000 square metres are divided into fire compartments."
    }
  ]
}
```

- `text` is copied from the note, character by character. With `cut: true` the paragraph is longer than the 800 characters shown. Ask for the same `memoId` and `paragraph` to get all of it, up to 20,000 characters.
- All words have to stand in one paragraph, or in the heading that it opens. Spaces, line breaks, Markdown marks and the case of A to Z make no difference. Other spellings do: `第十條` and `第 10 條` are different words. `wordsApart` names notes that hold all words, but not in one paragraph.
- Without a `query`, `memoId` lists the paragraphs in order. `page`, `paragraph` and `second` narrow it down. A note that is not marked gives `not_original`, so an empty answer always means that an original was searched.
- One answer reads up to 20 notes. `nextCursor` goes on from there.

No AI model is involved. The places are worked out from the note's own text while reading and are not stored:

| Place | Where it comes from |
|---|---|
| `paragraph` | Always there. Counted through the note from 1, without headings and page marks. It belongs to `revision`: after an edit the numbers can be others. |
| `page` | A line of its own that says that a page starts: `## Page 12`, `## 第 12 頁`, `<!-- page 12 -->`, `[Page 12]`, `【第 12 頁】`, or form feeds if there is none of these. |
| `section` | The heading above, or an article number at the start of a line: `第 12 條`, `第 12 條之 1`, `Article 12`. |
| `second` | The time in front of a line of a transcript, such as `[00:12:30]`, or the times of SRT and VTT subtitles. |

A bare `Page 12` or `12` is ignored, because it is usually the foot of the page that ends there. So when you turn a PDF into a note, put `## Page 12` in front of the text of each page. Without page marks there is no `page`, and nothing is guessed.

Tables, diagrams, posters and whiteboards are not split into passages, and the text inside attachments is not searched.
