<script setup lang="ts">
import { ref, watch } from 'vue'
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/vue'
import { useUiStore } from '@/stores/ui'
import { terminalFontFamily } from '@/utils/fonts'

// The way to paste where the page may not read the clipboard itself (plain
// http, or a refused permission): the user pastes into an ordinary text field
// with the browser's own long-press menu, and we send what is in it.
const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'send', text: string): void
}>()

// The text is shown as the terminal will show it.
const ui = useUiStore()
const text = ref('')
watch(
  () => props.open,
  () => (text.value = ''),
)
</script>

<template>
  <Dialog :open="open" class="relative z-50" @close="emit('close')">
    <div class="fixed inset-0 bg-black/60" aria-hidden="true" />
    <!-- At the top, so the soft keyboard does not cover it. -->
    <div class="fixed inset-0 flex items-start justify-center p-4">
      <DialogPanel
        class="w-full max-w-md rounded-xl border border-slate-700 bg-slate-800 p-4 shadow-xl"
      >
        <DialogTitle class="text-base font-semibold text-slate-100">Paste</DialogTitle>
        <textarea
          v-model="text"
          rows="4"
          autofocus
          autocapitalize="off"
          autocomplete="off"
          autocorrect="off"
          spellcheck="false"
          placeholder="Press and hold here, then choose Paste"
          class="mt-3 w-full rounded-md border border-slate-600 bg-slate-900 p-2 text-slate-100"
          :style="{ fontFamily: terminalFontFamily, fontSize: `${ui.terminalFontSize}px` }"
        />
        <div class="mt-3 flex justify-end gap-3">
          <button
            type="button"
            class="rounded-md px-4 py-2 text-sm text-slate-300 hover:bg-slate-700"
            @click="emit('close')"
          >
            Cancel
          </button>
          <button
            type="button"
            :disabled="!text"
            class="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            @click="emit('send', text)"
          >
            Send
          </button>
        </div>
      </DialogPanel>
    </div>
  </Dialog>
</template>
