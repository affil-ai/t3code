# Run your own T3 fleet

Copy this folder to a Linux host running stock [T3 Code](https://github.com/pingdotgg/t3code). Each person gets a persistent sandbox with a separate T3 identity and project. Your host links those environments and records their IDs locally. Slack, the chat bridge and an application database are all optional.

## Try it offline

Run these from the copied directory with Python 3.11+, Node 24, bash, jq, git and flock. The test driver uses temporary folders on your computer. It provides **no isolation** and must never run untrusted code.

```sh
python3 -B test_fleet.py
python3 -B sprites/tests/test_lifecycle.py -v
```

The lifecycle test exercises creation, identity, a temporary worker, jobs and teardown. The controller test covers owner conflicts, pinned environment IDs and routing.

## Create a personal Fly Sprite

1. Start T3 on the host and enable linked environments in Settings → Labs. Prepare a repository the guest can clone. For private repositories, supply access through your own credential hooks.
2. Follow [Fly setup](sprites/README.md#set-up-on-fly-sprites) through the installer. Use the example settings as a starting point. Keep the organization token, registry and person mappings under a private `~/.config/sprites`. The template is optional for personal sandboxes. Without its checkpoint each one starts from a full install. Temporary workers on Fly need it.
3. Copy `people.example.json` to `~/.config/sprites/people.json`. Pick a unique label and sandbox name for each person. Run the following in this directory, replacing `maya` with your label.

```sh
./fleet plan
./fleet provision maya
./fleet check maya
```

Only provision creates a billable machine. The example leaves automatic approvals off. Approve the specific name as described under [Approvals](sprites/README.md#approvals). A registered sandbox is checked on a repeat provision. If setup was interrupted before registration, inspect ownership before using `sprites/sprite-new` to repair it. Removing a name from the people file never deletes a machine.

4. Record each returned `environmentId` against its owner to detect replacement. If using Slack, add `slackUserId` too. After provisioning every listed owner, `./fleet routes` checks all machines and prints a `dmMachines` config fragment. It never edits the bridge. Set the bridge's access list separately.

## Labels

A sandbox has a name, such as `member-maya`, and a registry label, which `fleet` sets to its owner, `maya`. The people file is the source of that pairing. The worker broker and cleanup expect a label equal to the name, as `sprites/sprite-new member-maya member-maya` makes it. For a sandbox made with `fleet`, tell each one the exact pair in its private settings:

- Worker broker: `"labels": { "member-maya": "maya" }`
- Cleanup: `member-maya=maya` at the end of the [`registry` command](nightly-cleanup/README.md#private-commands)

A row with any other label is refused. Sandboxes whose label is their name need no setting.

## Optional services

- [Temporary workers](sprites/README.md#commands) let a T3 thread lease a machine to run a pushed revision. Run the reaper before enabling leases. Confirm deletion after release. A permanent machine and a lease have separate lifecycles.
- [Worker broker](worker-broker/README.md) lets linked machines request leases without holding provider credentials. It validates the caller's active thread through stock T3, applies a budget and runs the host's lease commands.
- [Cleanup and watchdog](nightly-cleanup/README.md) run independently. Start with dry runs and inspect what would be removed before enabling deletion.

## Use a different provider

Start with the [driver contract](sprites/DRIVER.md) and [local example](sprites/drivers/local-example.mjs). Implement `get`, `create`, `destroy` and `exec`. Set `driver` in the host's fleet settings. Supply stable machine IDs, a reachable HTTPS hostname matching the configured suffix, a Linux guest and a compatible service supervisor. Checkpointing and cloning are optional accelerators. The current guest scripts still call `sprite-env`, so a different runtime needs that command or an equivalent wrapper. Use the lifecycle tests as a porting checklist, then verify creation, link, restart and deletion on a disposable machine before handing it to anyone.
