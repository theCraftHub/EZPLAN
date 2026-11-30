# Overview redesign: "what needs me now"

Date: 2026-11-30. Owner chose approach B in conversation.

## Why
The owner finds the visuals messy and wants a streamlined workflow on every platform. Today the
plan Overview is two different screens: desktop has 13 equal, rearrangeable cards; phones get a
separate fixed stack missing milestones, critical path, workload and "next two weeks". Empty
features (Budget, Baseline, status update, Try a change) each take a whole card; Critical path,
Next two weeks and Up next list mostly the same tasks; Plan Check tips are louder than real
problems.

## Goals
- One Overview, same order and content on phone and desktop (one column on phones, two on desktop).
- Real problems first, in one place; the next two weeks of work second, in one list.
- Nothing that is empty takes a card.
- Everything that exists today stays reachable from the Overview.

## Non-goals
- New metrics or features; changing what any section computes.
- Home, master plan page, or other plan views.

## Anti-goals
- Hiding a real problem (overdue work, an approval waiting on you) behind a click.
- Losing anyone's saved choices without a sensible default.

## Approaches considered
- A. Tidy only: keep 13 cards, hide empty ones, use the desktop layout on phones. Cheap, still a wall
  of equal cards.
- **B (chosen):** reorganize around "what needs me now": numbers strip, Needs attention, Coming up,
  setup buttons, then collapsible sections.

## Design
```
[ progress ]  [ forecast finish ]  [ overdue ]  [ vs baseline ]  [ open risks ]  [ Plan Check ]

Needs attention                         Coming up (next 2 weeks)
  ⚠ Order cabinets is overdue (Jordan)    Jan 4  Get three quotes · Priya   ● critical
  ✋ Pick colors waits for your approval   Jan 7  ◇ Order placed (milestone)
  ...  or "All clear. Nothing needs you."  ...                       [Full checklist]

Get more from this plan:  [Set baseline] [Add costs] [Post an update]

▸ Milestones ▸ Workload ▸ Budget ▸ Baseline ▸ Latest status update ▸ Plan Check ▸ Try a change ▸ Recent activity
```
1. **Numbers strip:** today's "Key numbers" (progress, vs baseline, forecast finish, overdue, open
   risks and issues, Plan Check score), on phones too.
2. **Needs attention** (one list, most urgent first, each line links to where you act):
   overdue open tasks (one line each, up to 5, then "and N more"); tasks waiting for your approval
   (you are the approver, or "N tasks wait for approval" for plan managers); tasks slipped against
   the baseline ("3 tasks are behind the baseline, finish +2 working days"); over budget
   ("Heading $200 over budget"); status update due; open issues in the risk log; Plan Check
   findings of severity "problem". Warnings and tips stay in the Plan Check section.
   Empty: "All clear. Nothing needs you right now."
3. **Coming up:** open tasks under way or starting within 14 days, by start date, up to 8, with a
   "critical" tag on critical-path tasks, milestones marked, owner and dates, a status button for
   editors (as Up next has today), and "Full checklist". Replaces Critical path, Next two weeks and
   Up next.
4. **Get more from this plan** (editors only; each button disappears once that thing exists):
   Set baseline (no baseline), Add costs (plan has no money), Post an update (no update yet).
   Set baseline and Add costs open their section and scroll to it; Post an update goes to the report.
5. **Sections**, collapsible, in this order: Milestones, Workload, Budget, Baseline, Latest status
   update, Plan Check (header shows the score; tips are counted inside the section, where dismissals are known), Try a change, Recent activity. Each
   header shows a one-line summary when closed (e.g. "Budget: $1,200 of $1,400"). Open/closed state
   is remembered per person (account preference, like today's widget layout). Default: all closed.
   "Customize" (both platforms) lets you hide sections and move them up or down.
6. Plans inside a master plan: Try a change shows its existing "use the master plan" note.

## Calls left to the builder
Exact spacing, icons, summary wording for each closed section, and the "Coming up" row layout.
