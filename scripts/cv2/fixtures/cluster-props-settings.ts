import {
	propsErrorPayload,
	propsSettingsInvalidPayload,
	propsSettingsPartialPayload,
	propsSettingsSavedPayload,
	propsStatusPayload,
	propsStrategyPayload,
} from '../../../src/lib/discord/builders/props-settings.js'
import { type ClusterFixtures, FIXED } from './types.js'

const withoutFiles = <T extends { files?: unknown }>({
	files,
	...message
}: T): Omit<T, 'files'> => message

const MEMBER_ROLE_ID = '400000000000000004'

// New /props screens are V2 from the start, so each surface has only `after`.
const fixtures: ClusterFixtures = {
	cluster: 'props-settings',
	surfaces: [
		{
			id: 'S1',
			name: '/props status with strategy',
			after: () =>
				withoutFiles(
					propsStatusPayload(
						{ kind: 'enabled', channelId: FIXED.channelId },
						{
							kind: 'row',
							strategy: 'smart',
							enabled: true,
							postTime: '17:30',
							propsPerGame: 2,
							tallyNoun: 'FFC members',
						},
						{
							kind: 'checked',
							roles: [
								{
									role: { kind: 'everyone' },
									overwrite: 'unset',
									canView: true,
								},
								{
									role: { kind: 'role', id: MEMBER_ROLE_ID },
									overwrite: 'allow',
									canView: true,
								},
							],
							missingBotPermissions: [],
						},
					),
				),
		},
		{
			id: 'S1b',
			name: '/props status paused by autopost settings',
			after: () =>
				withoutFiles(
					propsStatusPayload(
						{ kind: 'enabled', channelId: FIXED.channelId },
						{
							kind: 'row',
							strategy: 'smart',
							enabled: false,
							postTime: '17:30',
							propsPerGame: 2,
							tallyNoun: 'FFC members',
						},
					),
				),
		},
		{
			id: 'S1c',
			name: '/props status, members cannot see the channel',
			after: () =>
				withoutFiles(
					propsStatusPayload(
						{ kind: 'enabled', channelId: FIXED.channelId },
						{ kind: 'default' },
						{
							kind: 'checked',
							roles: [
								{
									role: { kind: 'everyone' },
									overwrite: 'deny',
									canView: false,
								},
								{
									role: { kind: 'role', id: MEMBER_ROLE_ID },
									overwrite: 'unset',
									canView: false,
								},
							],
							missingBotPermissions: ['Embed Links'],
						},
					),
				),
		},
		{
			id: 'S1d',
			name: '/props status, channel unreachable',
			after: () =>
				withoutFiles(
					propsStatusPayload(
						{ kind: 'enabled', channelId: FIXED.channelId },
						{ kind: 'default' },
						{ kind: 'unreachable' },
					),
				),
		},
		{
			id: 'S2',
			name: '/props strategy updated',
			after: () => withoutFiles(propsStrategyPayload('smart')),
		},
		{
			id: 'S3',
			name: '/props strategy save unconfirmed',
			after: () =>
				withoutFiles(
					propsErrorPayload(
						'Pluto could not confirm the strategy was saved. Run /props status to see which strategy is active before trying again.',
					),
				),
		},
		{
			id: 'S4',
			name: '/props settings saved',
			after: () =>
				withoutFiles(
					propsSettingsSavedPayload({
						propsPerGame: 2,
						tallyNoun: 'FFC members',
						postTime: '17:30',
						channelId: FIXED.channelId,
					}),
				),
		},
		{
			id: 'S4b',
			name: '/props settings back to the shared schedule',
			after: () =>
				withoutFiles(propsSettingsSavedPayload({ postTime: null })),
		},
		{
			id: 'S5',
			name: '/props settings invalid input',
			after: () =>
				withoutFiles(
					propsSettingsInvalidPayload([
						'The post time must be a 24-hour UTC time such as 17:30, or "shared" to use the shared schedule.',
					]),
				),
		},
		{
			id: 'S6',
			name: '/props settings saved, channel not changed',
			after: () =>
				withoutFiles(
					propsSettingsPartialPayload(
						{ propsPerGame: 3 },
						FIXED.channelId,
					),
				),
		},
	],
}

export default fixtures
