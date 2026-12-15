import 'server-only';
import { releaseSettings } from '@ever-works/plugin-ai-chat/release';
import { hostedSummary, unavailable } from '@ever-works/plugin-ai-chat/discovery';

export function directoryPins() {
	return releaseSettings(process.env.WORK_SI_SERVICE_ORIGIN, process.env.WORK_SI_DIRECTORY_ORIGIN);
}

export async function directorySummary(full: boolean) {
	try {
		const pins = directoryPins();
		if (pins) return await hostedSummary(pins, full);
	} catch {
		return unavailable();
	}
}
