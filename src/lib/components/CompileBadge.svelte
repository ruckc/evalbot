<script lang="ts">
	import { Badge } from '@ruckc/truss-ui';
	import type { Criterion } from '#lib/types';

	let { status }: { status: Criterion['compileStatus'] } = $props();

	const text: Record<Criterion['compileStatus'], string> = {
		uncompiled: 'Not compiled',
		compiled: 'Compiled',
		stale: 'Measures outdated',
		error: 'Compile failed'
	};
</script>

<Badge
	{status}
	statusMap={{ uncompiled: 'neutral', compiled: 'success', stale: 'warning', error: 'danger' }}
	dot
>
	{text[status]}
</Badge>
