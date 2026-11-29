# We Built an Animation Studio in Three Days. Then We Deleted It.

*A story about building too much on purpose, and the small, stubborn idea that was hiding inside it.*

---

Most of us were taught to stay in our lane.

Pick one thing. Do it well. Don't wander into somebody else's job. It's good advice, and most of the time it's right.

But let me ask you something. How do you know which lane is yours before you've driven a little outside it?

This is the story of a week where we ignored the advice completely. We built far too much, kept almost none of it,
and found the one idea that made the whole thing worth it. And I'm fairly sure we'd never have found it any other way.

---

## Building got cheap

A few years ago, building something big on a whim was a serious decision. If you were making a drawing app and
thought, *what if it also did animation?*, you were looking at months of work and a real chance of sinking the whole
project.

That's not true anymore. With today's cloud tools and an AI pair programmer, a tiny team can build a whole new
product surface over a weekend and have people trying it by Monday.

So when we started Underdraw, a drawing studio where you draw with your own hand, AI helps when you ask, and everything
you make is easy to find again, we didn't hold back. Every time someone said *wouldn't it be cool if…*, we just built
it.

---

## Three days of yes

On the first day, we built a motion-capture page, where your body could move a drawing around the screen.

On the second day, Underdraw became a place to *draw it once and animate it anywhere.* We added AI keyframes. We built
an AI director that would pitch a short scene, choreograph it, and remember every take so it never repeated itself.
We added ten-second shots, snow and rain effects, public links for sharing your scenes, and an app you could install
and use in airplane mode. We even built a little lab where every animation was secretly a piece of code you could
read and edit, with a search that could find animations by how their code *moved*.

On the third day, we kept going. Characters got automatic skeletons so their arms and legs could swing. You could
drag your finger to draw the path something should travel. Flipbooks you could flick through with your thumb, print
on paper, or turn into a video.

By the end of that third day, Underdraw had grown to more than 21,000 lines of code and 86 different things the server
knew how to do. The home page asked you to choose between saving an "asset" or an "idea." The studio walked you
through three stages: make an asset, make a shot, make a flipbook.

If you'd seen it, you'd probably have said *wow.* And then, a second later, *wait, what is this, exactly?*

---

## The idea nobody planned

Here's the part I didn't expect.

Somewhere in the middle of all that animation work, we hit a problem that seemed small at the time. An artist would
want to fix something in a drawing, like *make the head rounder.* The obvious answer is to ask an AI image model for a
better version.

But think about what a drawing means in animation. It isn't one picture. It's the same character on frame one, frame
two, frame three, all the way through the scene. If the AI redraws frame one, it no longer matches the others. Ask it
to redraw every frame, and you get a dozen slightly different foxes, all wobbling against each other.

So we were pushed into a strange little workaround. Instead of asking the AI for a new picture, we asked it for a
*plan*. We numbered every line in the drawing and let the AI answer with short instructions: *this line is meant to
be a circle, smooth that one, make these two a bit bigger.* Then ordinary code carried out the plan on the artist's
own lines, and simply replayed the same plan on every other frame.

It went out in the same update as the skeleton button and the flick-through flipbook. One bullet point among many. We
didn't think much of it.

Now, keep that in your pocket for a minute, because it matters more than anything else in this story. The best idea
we had came straight out of the part of the product we were about to throw away. We'd never have needed it if we had
stayed a simple drawing tool.

---

## Then someone told us the truth

We used it. We put it in front of people. And the most useful feedback came in one honest sentence:

> *"The rig doesn't seem to be working. But the Refine stuff is working magically."*

Have you ever had a moment like that? Where all the things you were proud of fade into the background, and the
throwaway thing is the one that lights someone up?

The skeletons were clever, but fragile. The AI director was fun, but it put the AI in charge of telling the story,
and that never sat right with us. The code lab was a neat demo that almost nobody needed. The effects, the share links,
the flipbook videos: each one was fine by itself. Together, they buried the single moment that made someone say
*magic*.

And every one of them was spending something we couldn't get back: the attention of the person using it. Code had
become nearly free. People's attention never will be.

---

## So we deleted it

Not hid it. Not tucked it behind a menu. We deleted the animation studio.

The director, the skeletons, the motion paths, the weather, the shots, the share links, the code lab, the
motion-capture page, and the "ideas" that competed with "assets" for your attention. We even deleted three of our own
blog posts, because they described features that no longer existed.

When the dust settled, Underdraw was about 40 percent smaller. The main studio file went from more than 8,000 lines to
about 5,000. The server went from 86 jobs to 56. And instead of several kinds of things you could save, there was
just one: an asset.

I won't pretend it didn't sting. Deleting work feels like admitting you wasted it.

But we didn't waste it. Those three days are how we found out what mattered. You can't get that kind of clarity from
a planning document. You have to build the thing and watch.

---

## Keeping the idea, not the feature

The tricky part of pruning isn't the deleting. It's figuring out what the winner actually *is*, underneath the
feature that happened to carry it.

At first, the plan-instead-of-picture trick looked like an animation feature. But when we looked closer, it was
really a belief about how AI should treat an artist: *the AI decides what should change, and the artist's own work is
what changes.* AI is good at seeing what's off. Code is good at being exact. Let each do its part, and the artist
never loses their pencil.

Once we saw it that way, it became the backbone of everything we kept.

When you're stuck, Underdraw suggests one thing to draw and lets you draw it. When you need to see what a left fist
looks like, it draws just that part, off to the side, as a reference. When you want to see your character in a
rainy street, it paints the scene and puts your own lines back on top, untouched. AI points. You decide.

And the thing at the center of it all turned out to be the humble asset. One character. One prop. One background.
Easy to find again by how it looks or what it means, saved in every version, and ready to export as layered files to
the animation software artists already use.

We'd been trying to *be* that animation software. It turns out the better job was handing it something great.

---

## Then we caught ourselves doing it again

You'd think we'd have learned. But a little later, we noticed we were overreaching again, just more quietly.

Underdraw has its own pens and brushes. And someone asked us, kindly but plainly: *is any artist really going to give
up Procreate or Photoshop for this?*

They weren't. Their brushes are years ahead of ours, and they always will be. We were trying to win somebody else's
game.

So this time we pruned our ambition instead of our code. Underdraw stopped trying to be the place where all art gets
painted, and became the place art goes to be *found*. Now you can drop a layered file straight from Photoshop,
Procreate, or Krita onto Underdraw. Every layer arrives exactly as painted, and it becomes an asset you can search,
version, and export a few seconds later. Keep painting where you love to paint, drop the same file again, and it's
simply the next version.

Same lesson, smaller scale. Stop fighting for a lane you can't win, and get really good at the one you can.

---

## A few things we'd tell a friend

If you're building something right now, here's what we'd pass along.

**Build past your edges, on purpose.** When building is cheap, the fastest way to learn what matters is to make more
than you need and watch what people actually reach for.

**But know when the exploring is over.** At some point the answers start repeating. That's your cue to stop adding and
start cutting.

**Listen for the one sentence.** You're not looking for a survey. You're looking for the moment someone says *this
part is magic*, usually about the thing you almost didn't build.

**Keep the idea, not the feature.** Ask what the winning feature is really *about*. That's the part to build
everything else on.

**Be kind on the way out.** When you remove things, move anything worth saving before you do. We turned every old
"idea" into an asset before retiring the old storage, so nobody's work vanished.

**Delete your own writing, too.** If your docs and blog posts still describe the sprawl, people will still see the
sprawl.

---

## The nerve to delete

It doesn't take much imagination to stay inside the box you started in. And it doesn't take much discipline to let a
product grow until nobody can explain it.

The hard, good work lives in between. Build past your edges, because building is cheap now and the truth is out
there, not in your plan. Then let go of everything that didn't earn its place, because people's attention is precious
and always will be.

We built an animation studio in three days. We deleted it in one sitting. What's left is smaller, calmer, and finally
easy to explain:

Your pencil makes the art. AI sparks it. And everything you make is easy to find again.

We'd never have found that sentence without first building everything it isn't.
