## What and why

<!-- One or two sentences. Link the ticket. -->

## Checks

- [ ] `npm run check:all` passes locally
- [ ] Changeset added if this ships (`npx changeset`); breaking changes are `minor` in 0.x and start with "Breaking:"
- [ ] `npm run contract` run and `contract/` committed if a public contract changed

## Contract change

Breaking: yes / no

<!-- The contract gate cannot see every break (for example a new required config
field is only an added line). The reviewer confirms this line. -->
