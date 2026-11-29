# Ask the AI for a Plan, Not a Picture

*What happens when you let AI help an artist without handing it the pencil.*

---

It's late, and Maya has been drawing the same fox for two hours.

You probably know the feeling, even if you've never drawn a fox. The pose finally works. The tail has that lazy curl
she was chasing all evening. There's a little crooked smile on its face that she didn't plan, and she loves it.

But the head is lumpy. More potato than circle. And the left ear came out a touch too small.

She knows exactly what's wrong. She's just tired, and she doesn't want to redraw it.

So she does what a lot of us do now. She types a request into an AI tool: *make the head rounder.*

A few seconds later, a fox appears. And it's lovely. Clean lines, a perfect round head, two tidy ears.

Look closer, though. The tail curl is gone. The pose has shifted a little. That crooked smile has been ironed into a
polite, generic grin. Every single line on the screen is new.

Nothing is technically *wrong* with it. It's a nice fox.

It's just not hers anymore.

---

## So what went wrong?

It's tempting to say the AI got it wrong. But think about what Maya actually asked for. She asked for one small fix.
What she got was a whole new drawing that happens to include the fix.

That's not the AI misbehaving. That's the only thing an image model knows how to give you: a new picture. Ask it to
change one line, and it repaints every pixel, because pixels are all it has.

And here's the part that stings for artists. Those two hours weren't about the *idea* of a fox. They were about a
hundred small decisions only Maya made. A picture-in, picture-out tool can't keep those decisions. It can only make
new ones.

So let me ask you a question. If you could design the perfect helper for Maya at that moment, what would it do?

---

## Think about your best teacher

Picture the best teacher you ever had. Art, music, writing, it doesn't matter.

When your work was off, did they take it from you and redo it?

Probably not. More likely they leaned over your shoulder and pointed. *That's meant to be a circle. This line is a
little shaky. The ears could be bigger.* Then they handed it back, and you made the changes.

The work stayed yours. And you understood why it got better.

That's the thing about good teachers. Their gift isn't doing the work. It's *seeing* what's off and naming it
clearly.

Now here's the interesting part. Seeing what's off is exactly what modern AI is good at. Show one a drawing and it can
tell you, fast and usually right, that the head is meant to be round or that a shape was left open.

What it's bad at is stopping there.

So what if we only asked it for the pointing finger? And let something else be the hand?

---

## Giving every line a name

That's what we built in Underdraw, and it starts with one small decision.

In Underdraw, a drawing isn't stored as a picture. Every line Maya draws is saved as a *stroke*: the path her pen
traveled, how hard she pressed, the color, the width, the order she drew it in.

Once every line is its own thing, every line can have a name. S0, S1, S2, and so on.

So when Maya taps **Refine** and types *rounder head, bigger ears*, the AI sees her drawing with a small number on
each stroke, plus a short description of each one. And it gets one rule it isn't allowed to break: **don't redraw
anything.**

Instead, it has to answer using a handful of plain verbs. Smooth this. This is meant to be a line, or a curve, or a
circle, or an oval. Close this gap. Remove this stray mark. Move, scale, or turn these together.

So it doesn't send back a fox. It sends back something that reads like a note from a teacher:

```
circle(S0) · smooth(S3) · transform(S1, S2, ×1.3)
```

In plain words: *the head should be a circle, steady the tail line, make both ears about a third bigger.*

---

## Then the studio picks up the pencil

Now ordinary, predictable code takes over. No guessing, no imagination.

It takes Maya's actual head stroke, with her pressure and her color, and fits it to a true circle. It gently steadies
the tail line while keeping both ends exactly where she put them. It scales the two ears together, right where they
are.

And everything the note didn't mention? It isn't "redrawn to look the same." It's simply left alone. The tail curl is
still there. So is the crooked smile.

Then Underdraw shows her a preview. Nothing has changed yet.

<p align="center"><img src="docs/screenshots/04b-refine.png" alt="Refine previews the plan circle(S0): the head becomes round, everything else stays as drawn" width="620"></p>

The note itself sits right there at the bottom of the screen. She can keep it, hold a button to flip back and forth
between before and after, ask for another try, or skip it entirely. If she keeps it and changes her mind a minute
later, one undo puts everything back.

And she never had to stop drawing. Refine works quietly in the background, and anything she draws while it thinks
stays put.

---

## Why does a note work better than a picture?

It sounds like a small technical choice. But sit with it for a second, and you'll see it changes how the whole thing
feels.

**Her lines survive.** A new picture replaces everything, even the parts that look the same. A note only touches the
lines it names.

**She can read what happened.** When an AI hands you a new picture, you're left squinting at two images trying to
spot the difference. A note takes two seconds to read. If it wanted to delete her favorite line, she'd see it right
there, before anything happened.

**It can't run off.** Because the answer is a short list of known verbs, the studio can check it first. Unknown verbs
get ignored. Scaling stays between half and double. Turning stays under 60 degrees. And if a "cleanup" tries to remove
most of the drawing, the studio simply refuses. Cleaning up should never mean erasing.

**It's honest about who did what.** Any line Refine reshapes or adds is marked as touched by AI, and that mark travels
with the drawing into every save and every export. A small meter on the canvas shows how much is her hand. The lines
it left alone are, plainly and provably, hers.

**Each side does what it's good at.** The AI is great at judgment: *that's meant to be round.* Code is great at
precision: *here's a perfect circle through those exact points.* When you ask one system to do both, you get a
beautiful picture that isn't yours. When you split the work, you get her drawing, only better.

---

## Once you see it, you see it everywhere

That one idea, AI points and the artist decides, ended up shaping everything else we built.

When Maya is stuck staring at a blank page, **Spark** suggests one thing to draw and tells her why it might fit. It
doesn't draw it. She does.

When she needs to see what a left fist looks like from the front, **Reference** draws just that one part, in her
style, off to the side of her drawing. Something to look at, not something that replaces what she made.

When she wants to see her fox on a rainy pier, **Moment** paints the scene, then puts her own original lines back on
top, untouched.

Even the screen respects it. On a wide screen, all the AI tools open in a panel *beside* the paper. They never cover
her drawing.

---

## What it can't do

It's worth being honest about the limits.

A handful of verbs is a small vocabulary, on purpose. Refine can round, straighten, steady, close, tidy, and resize.
It can't invent a new pose for you. Sometimes it'll tell you there's nothing to change.

It can also pick the wrong verb. It might decide your lumpy shape is meant to be a circle when you liked it lumpy.
That's exactly why every change is a preview first.

And it only works on lines you've drawn in the studio. If you bring in a painting from another app, its pixels stay
exactly as you painted them.

We think those are the right trade-offs for a tool that won't take the pencil out of your hand.

---

## Back to Maya

Let's give her the night she deserved.

Same fox. Same lumpy head. She taps Refine, types *rounder head, bigger ears*, and goes back to adding whiskers while
it thinks.

A moment later, a preview fades in. The head is round. The ears are a little bigger. And at the bottom of the screen,
in plain text:

```
circle(S0) · transform(S1, S2, ×1.3)
```

She reads it in a second. Head and ears, nothing else. She holds the compare button and flips back and forth twice,
just to be sure.

The tail curl is still there. The crooked smile is still there.

She presses Enter.

It's still her fox. It's just the fox she meant to draw.

---

Maybe the best AI for artists isn't the one that draws the prettiest picture. Maybe it's the one that can see what's
wrong, say it plainly, and then hand the pencil back.

Ask it for a plan, not a picture.
