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
| Add notes, files and notebooks | Replace, rename or delete files |
| Change titles and tags | Move them out of the marked notebook |
| Bring them back from the trash | Merge or trash them, or empty a trash that holds one |
| | Delete a notebook that is marked, stands below a marked one or holds an original, also if it is empty or the original is in the trash |
| | Have a poster drawn again, because the result is saved into it |

The check is part of the transaction that writes. A mark that was set a moment before counts, and a request that touches one original among several notes changes none of them.

A deleted file cannot come back with a transaction. So when an agent deletes files, or notes with files for good, the transaction takes the files from their notes first, and only then are they deleted from the storage. A file that has been taken never belongs to a note again. That is why a mark never has to wait for a deletion, and why a deletion that is still running, however long it takes, cannot reach a file of a note that is an original by then.

If the storage does not answer, the deletion counts as done all the same. The file no longer belongs to any note, and EdgeEver tries again after an hour until it is gone. The table `deleted_files` lists what is still in the storage. When a person deletes, the files go first as before, and if the storage fails, everything stays as it was.

Work that runs by itself counts as an agent as well, because no person decides about the note at that moment:

- A sync with a connected service does not write into an original. The link shows a conflict, and a person can take the change over for that note. The rest of the sync goes on.
- A public form is closed while its table is an original.
- A poster that was queued for drawing before the mark is not saved.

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
- All words have to stand in one paragraph, or in the heading that it opens. Spaces, line breaks, Markdown marks and the case of A to Z make no difference. `wordsApart` names notes that hold all words, but not in one paragraph.
- The number in a reference is found in every spelling: `第 10 條`, `第１０條`, `第十條` and `第一○條` are the same, and so are `第 10 條之 1`, `第十條之一` and `第 10-1 條`. This goes for 編, 章, 節, 條, 項, 款, 目 and 點, up to 9999. `第 10 條` also finds 第 10 條之 1, and never 第 110 條. A number ends where a reader sees it end: in `第十條之十**一**` it is 11, also in the `section`, while `第 10 條之 1[1]` and `第 3~5 條` are neither 第 10 條之 11 nor 第 35 條. A `query` with a reference is read as a reader sees it, so a piece that you copied with its link, Markdown or HTML finds the plain text too. Outside of references, `一千` and `1000` are different words, and so are `條` and `条`.
- Without a `query`, `memoId` lists the paragraphs in order. `page`, `paragraph` and `second` narrow it down. A note that is not marked gives `not_original`, so an empty answer always means that an original was searched.
- One answer reads up to 20 notes. `nextCursor` goes on from there.

No AI model is involved. The places are worked out from the note's own text while reading and are not stored:

| Place | Where it comes from |
|---|---|
| `paragraph` | Always there. Counted through the note from 1, without headings and page marks. It belongs to `revision`: after an edit the numbers can be others. |
| `page` | A line of its own that says that a page starts: `## Page 12`, `## 第 12 頁`, `<!-- page 12 -->`, `[Page 12]`, `【第 12 頁】`, or form feeds if there is none of these. |
| `section` | The heading above, or an article number at the start of a line: `第 12 條`, `第 12 條之 1`, `第 12-1 條`, `Article 12`. |
| `second` | The time in front of a line of a transcript, such as `[00:12:30]`, or the times of SRT and VTT subtitles. |

A bare `Page 12` or `12` is ignored, because it is usually the foot of the page that ends there. So when you turn a PDF into a note, put `## Page 12` in front of the text of each page. Without page marks there is no `page`, and nothing is guessed.

Tables, diagrams, posters and whiteboards are not split into passages, and the text inside attachments is not searched.
