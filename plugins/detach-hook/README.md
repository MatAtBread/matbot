# @matatbread/matbot-detach-hook

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

Detaches a turn that has made 5 tool calls, or has run for 30 seconds, so the conversation is free for the
next message while the turn carries on beside it (`SessionRunner.detach`). What it places back is its
conclusion (`resultDetail: 'conclusion'`): the request, the final reply, and its work folded into a trail.
The detach's `reason` says which limit it was, for example "Detached after 5 tool calls by
matbot-detach-hook".

An **Example**: the limits are fixed. Each is an async function returning a constant (`defaultLimits`), the
shape a setting read would take, and `detachHooks(services, limits)` takes others.

A detach lands after the tool call in flight, at the turn's next round boundary. It is not asked for a
sub-turn, and a turn waiting on a person's answer is not detached: the limit is checked again at its next
tool call. Without a session runner (`services.run`) the plugin does nothing.
