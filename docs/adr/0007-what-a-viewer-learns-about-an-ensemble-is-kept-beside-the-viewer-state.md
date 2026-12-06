# What a Viewer learns about an ensemble is kept beside the viewer state, unless it is shown

Only a Viewer can read an ensemble's file, so the Room learns facts about an ensemble from Viewers' realized reports. Such a fact goes into the viewer state only if it describes what the Viewers show. The **current ensemble group** is shown, so once a Viewer has drawn a load, the state names it in place of the unnamed default. The ensemble's kind also belongs in the state, since it decides how the structure is drawn. The list of an ensemble's group keys is not shown. It is a menu, so the Room keeps it beside the viewer state, the way it keeps realized reports and failures. It shows the list to the model in the replies of `load_ensemble` and `read_viewer_state`, and uses it to refuse `select_ensemble_group` with a key the ensemble does not hold.

## Considered Options

- **The key list in the viewer state, beside `kind`.** Rejected: the viewer state is the record of what Viewers show (ADR 0001), and every broadcast would carry back to the Viewers a list of hundreds of keys (440 for an ENCODE CNDB) that they reported themselves.
- **The key list only in the load's reply, not kept.** Rejected: the Room could not check a selected key, and a later reader of the state could not find the list.
- **The Room keeps the state's group key `null` for the default, and `null` matches any key.** Rejected: only a Viewer knows which group is the default, so the Room's place comparisons would match too much, and the model would have no chromosome to follow.

## Consequences

- After a load, and until the first Viewer reports, the group key is `null`, the list is unknown, and a selected key goes unchecked. The Viewer reports the failure instead, as with a render style asked of a point cloud.
- The Room fills in the group key only while it is `null`, never overwrites a named key, and records it without a new version: the Viewers already show it.
- A session saved after the draw carries the named group key (ADR 0004). The key list never travels in a session.
- A Viewer that predates these reports leaves the key `null` and the list unknown, as before.
