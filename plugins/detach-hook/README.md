# @matatbread/matbot-detach-hook

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

Detaches a turn that has made 5 tool calls, or has run for 30 seconds, so the conversation is free for the
next message while the turn carries on beside it (`SessionRunner.detach`). What it places back is its
conclusion (`resultDetail: 'conclusion'`): the request, the final reply, and its work folded into a trail.
The detach's `reason` says which limit it was, for example "Detached after 5 tool calls by
matbot-detach-hook".

## `detach_config`

```json
{ "action": "set", "maxToolCalls": 8, "maxElapsedSeconds": 120 }
```

`get` reports the limits in force and the defaults, `set` changes either or both, and `clear` restores the
defaults. They are kept in the plugin's settings and read as each turn starts, so a change applies from the
next turn: a turn already running keeps the limits it started with.

## Behaviour

A detach lands at once, even in the middle of a long tool call, which carries on with the detached turn. It is not asked for a
sub-turn, and a turn waiting on a person's answer is not detached: the limit is checked again at its next
tool call. Without a session runner (`services.run`) the plugin does nothing.

`detachHooks(services, limits)` installs the hooks with limits of your own (`DetachLimits`, two async
functions), in place of the settings.
