# Ask the AI for a Plan, Not a Picture

*How Inkling lets AI help an artist without ever taking the pencil.*

---

It's 1 a.m. and Maya has been drawing a fox for two hours.

The pose is right. The tail has that lazy curl she wanted. But the head is a wobbly potato, and one ear is a little
too small. She's tired. She knows exactly what's wrong. She just doesn't want to redraw it.

So she does what everyone does now. She asks an AI to fix it: *"make the head rounder."*

A few seconds later, a fox appears. It's beautiful. Clean lines, perfect circle, lovely ears.

It is also not her fox.

The tail curl is gone. The pose shifted. The little crooked smile she liked, the one that made it *hers*, has been
smoothed into a generic grin. Every line on the screen is new. Two hours of drawing, replaced in two seconds.

Maya didn't get help. She got a replacement with a helpful smile.

Hold on to that feeling, because it's the whole problem in one moment. And it raises a simple question:

**What would it look like for AI to help Maya without taking her pencil?**

---

## How a great teacher helps

Think about the best art teacher you ever had.

When your drawing was off, they didn't grab your pencil and redraw it. They leaned over your shoulder and *pointed*.

"That's meant to be a circle."
"This line is shaky. Steady it."
"The ears could be a bit bigger."

Then they handed it back. **You** made the change. The drawing stayed yours, and you learned something.

A great teacher's gift isn't drawing. It's *judgment*: seeing what's wrong and naming it.

Now notice something about today's AI image models. Judgment is exactly what they're good at. Show one a drawing and
it can tell you, instantly and usually correctly, that the head is meant to be round, that a line wobbles, that a
shape was left open.

What they're bad at is restraint. Ask for a fix and they give you a new picture, because a picture is the only thing
they know how to give.

So what if we asked for something else?

**What if we asked the AI for the teacher's pointing finger, and let plain code be the hand?**

---

## The trick: number the strokes

In Inkling, a drawing isn't a photo. It's data. Every line Maya draws is saved as a *stroke*: the exact path her pen
took, how hard she pressed, the color, the width, and the order she drew it in.

That one decision makes everything else possible. Because if every stroke is a separate thing, every stroke can have
a **name**.

When Maya taps **✦ Refine** and types *"rounder head, bigger ears,"* here is what Gemini actually sees:

1. A picture of her drawing, with a small violet number on every stroke: S0, S1, S2…
2. A short list describing each one, something like *"S0: dark green, 41 points, a closed loop, about 210 pixels
   wide."*
3. Her request.
4. One firm rule: **you do not redraw strokes.**

Instead, the model must answer in a tiny vocabulary. Eight verbs, no more:

| Verb | Means |
| --- | --- |
| `smooth` | Steady a shaky line, keep its shape |
| `line` | This is meant to be straight |
| `curve` | This is meant to be one clean arc (a smile, a brow) |
| `circle` | This is meant to be a circle (a head, an eye) |
| `ellipse` | This is meant to be an oval (a body, an egg) |
| `close` | This shape has a small gap. Close it |
| `delete` | A stray speck or a doubled line |
| `transform` | Move, scale, or turn a group of strokes together |

So for Maya's fox, the AI doesn't send back a fox. It sends back a sentence. Something like:

```
circle(S0) · smooth(S3) · transform(S1, S2, ×1.3)
```

*"The head is meant to be a circle. Steady the tail line. Make both ears 30% bigger."*

That's the teacher's pointing finger, written down.

---

## Then the studio does the drawing

Now plain, boring, predictable code takes over.

It takes Maya's actual stroke S0, the one she drew, with her pressure and her color, and fits it to a true circle.
It runs a gentle smoothing pass over S3, keeping the ends exactly where she put them. It scales S1 and S2 together
around their center, so the ears grow together, right where they are.

Everything the plan didn't mention, which is most of the drawing, is untouched. Not "similar." *Untouched.* The tail
curl is still there. The crooked smile is still there.

Then Inkling shows her a **preview**. Nothing has changed yet.

<p align="center"><img src="docs/screenshots/04b-refine.png" alt="Refine previews the plan circle(S0): the head becomes round, everything else stays as drawn" width="620"></p>

The bar at the bottom shows the plan itself, as code. Maya has four choices:

- **Keep it** (press Enter).
- **Hold to compare**: press and hold, and the preview steps aside so she sees her original.
- **↻**: another try.
- **Skip** (press Esc): nothing happened.

If she keeps it and changes her mind a minute later, one **Undo** brings her layer back exactly as it was.

And she never stopped drawing. Refine works in the background. Anything she draws while it thinks is kept, too.

---

## Why a plan beats a picture

This sounds like a small technical choice. It isn't. It changes the relationship between the artist and the machine
in five ways.

### 1. Your lines survive

When an AI returns a picture, every pixel is new, even the ones that look the same. When it returns a plan, only
the strokes it names are touched. Everything else is your original data, exactly as you drew it.

### 2. You can read what it did

A new picture is a black box. You can only compare it by squinting. A plan is a sentence you can read in two seconds:
*circle the head, smooth the tail, bigger ears.* If the AI wanted to delete your favorite line, you'd see it, right
there in the plan, before anything happened.

### 3. It can't run wild

Because the answer is a short list of known verbs, the studio can check every edit before running it:

- Unknown verbs are thrown away.
- Edits that point at strokes that don't exist are thrown away.
- Scaling is limited to between half and double. Turning is limited to 60 degrees.
- A "cleanup" that tries to delete most of the drawing is refused. Cleaning up should never mean erasing.

You can't put guardrails like that on a picture. You can on a plan.

### 4. It's honest about who made what

Every stroke Refine reshapes or adds is quietly marked as *touched by AI*, and that mark stays with it forever: on
the canvas meter that shows how much is your hand, in the asset's history, and in every export. Strokes it left alone
stay plainly, provably yours. No guessing, no "mostly hand-drawn" vibes. It's arithmetic.

### 5. The right tool does each job

Here's the quiet principle underneath it all. AI models are brilliant at **judgment**: *that's meant to be round.*
Code is brilliant at **precision**: *here is a perfect circle through those exact points.* Asking one system to do
both is how you get beautiful pictures that aren't yours.

So we split the work. The model decides *what* should change. The studio's geometry decides *how*. Each does the job
it's best at, and neither reaches into the other's job.

---

## One idea, everywhere

Once you see "AI points, the artist decides," you start building everything that way. Every AI feature in Inkling
follows the same rule:

- **💡 Spark.** Stuck? AI suggests *one thing to draw*, with a reason it fits your library. It doesn't draw it. You do.
- **✋ Reference.** Need to see a left fist? AI draws just that part, in your style, *beside* your drawing on its own
  layer. A reference to look at, not a replacement for what you drew.
- **🎬 Moment.** Want to see your character on a stormy pier? AI paints the scene, then Inkling pastes *your own
  pixels* back on top, so your lines are never redrawn.
- **◎ Patterns.** Voyage AI notices that your rocket set has no background yet, or that two of your designs are too
  easy to confuse. It points. You decide what to make.

And the paper itself is protected. On a wide screen, every AI panel lives in its own rail *beside* the canvas, never
on top of your drawing. The page is yours. AI waits in its lane.

---

## What it can't do (yet)

Honesty matters here, so let's be clear about the limits.

- **Eight verbs is a small vocabulary.** Refine can round, straighten, steady, close, tidy, and resize. It can't
  invent a new pose. That's on purpose, but it means some requests come back with *"nothing to change there."*
- **The AI can pick the wrong verb.** Sometimes it'll call a lumpy shape a circle when you meant a lumpy shape. That's
  exactly why every plan is a preview first, and why "Hold to compare" exists.
- **It only works on strokes.** If you brought in a painted PSD from Photoshop or Procreate, its pixels stay exactly
  as painted. Refine can tidy what you draw on top, but it won't repaint your painting.

These are the trade-offs of a tool that refuses to take the pencil. We think they're the right ones.

---

## Back to 1 a.m.

Let's give Maya her night back.

Same fox. Same wobbly head. She taps **✦ Refine** and types *"rounder head, bigger ears."* She keeps drawing
whiskers while it thinks.

A moment later, a preview fades in. The head is round. The ears are bigger. And down in the corner, in plain text:

```
circle(S0) · transform(S1, S2, ×1.3)
```

She reads it in a second. Head, ears. Nothing else. She holds **Hold to compare** and flicks between before and
after, twice, just to be sure. The tail curl is still there. The crooked smile is still there.

She presses Enter.

It's still her fox. It's just the fox she meant to draw.

---

The best AI for artists isn't the one that draws the best picture. It's the one that knows exactly what's wrong,
says so in plain words, and then hands the pencil back.

**Ask the AI for a plan, not a picture.**

---

*Inkling is a studio for 2D animation assets: draw them here or bring in your own layered files, refine them with
AI on your terms, find them again by look, meaning, or a doodle with Voyage AI, and export them to the animation
software you already use. The code for Refine lives in `backend/ai.py` (the plan) and `studio.js` (`applyEdits`,
the geometry).*
