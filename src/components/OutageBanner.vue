<script setup lang="ts">
import { ExclamationTriangleIcon } from '@heroicons/vue/24/outline';
import { campusTime, frenchDate, campusDate } from '../../shared/calendar';
import { hasData, lastFetched, loading, outage } from '../scripts/calendarStore';
const readAt = (iso: string) => `${frenchDate(campusDate(iso), { day: 'numeric', month: 'long' })} à ${campusTime(new Date(iso))}`;
</script>

<template>
<div v-if="outage" class="outage" role="status">
  <ExclamationTriangleIcon aria-hidden="true" />
  <p><strong>Le site CELCAT de l’IUT est en panne.</strong> <template v-if="hasData && lastFetched">Voici notre copie du {{ readAt(lastFetched) }} : un changement récent peut manquer.</template><template v-else-if="!loading">Nous n’avons pas de copie de cette semaine : elle s’affichera dès que CELCAT répondra.</template></p>
</div>
</template>
