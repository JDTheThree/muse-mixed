import {REST} from '@discordjs/rest';
import {Routes} from 'discord-api-types/v10';
import Command from '../commands/index.js';
import {serializeCommandsForGuild} from './play-command-name.js';

interface RegisterCommandsOnGuildOptions {
  rest: REST;
  applicationId: string;
  guildId: string;
  commands: Array<Command['slashCommand']>;
  playCommandName?: string | null;
}

const registerCommandsOnGuild = async ({
  rest,
  applicationId,
  guildId,
  commands,
  playCommandName,
}: RegisterCommandsOnGuildOptions) => {
  await rest.put(
    Routes.applicationGuildCommands(applicationId, guildId),
    {body: serializeCommandsForGuild(commands, playCommandName)},
  );
};

export default registerCommandsOnGuild;
