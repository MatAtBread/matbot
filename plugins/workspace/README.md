# @matatbread/matbot-tool-workspace

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

Read, show, write, copy, list, query and delete files in the session workspace, and read, show or keep what the user attached to a conversation. Files written here are viewable: when a frontend that serves files is running, ask it for a file's link (the web frontend's url_for_resource tool) rather than guessing a URL.


Where [control-ui](../frontend/control-ui) is loaded, it describes a **Files** panel ([src/panel.ts](src/panel.ts)): the workspace's files, grouped by type or by the conversation that made them, to open (by its namespace and name, as the frontend opens any file), delete or describe.