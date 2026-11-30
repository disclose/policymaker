<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'

import AppButton from '@/components/AppButton.vue'
import TextInput from '@/components/TextInput.vue'
import { trackEmailRequest } from '@/domain/analytics'
import { isEmailAddress } from '@/domain/channels'
import { requestEmailDelivery, type EmailDeliveryConfig, type EmailOutcome } from '@/domain/emailDelivery'
import { loadTurnstile, TURNSTILE_ACTION } from '@/domain/turnstile'
import { usePolicymaker } from '@/state/policymaker'

const props = defineProps<{ config: EmailDeliveryConfig }>()

const { configuration } = usePolicymaker()

const open = ref(false)
const email = ref('')
const newsletter = ref(true)
const honeypot = ref('')
const touched = ref(false)
const sending = ref(false)
const outcome = ref<EmailOutcome | 'check_unavailable' | ''>('')
const token = ref('')
const widget = ref<HTMLElement>()
let widgetId: string | undefined

const validEmail = computed(() => isEmailAddress(email.value) && !/\s/.test(email.value.trim()))
const emailError = computed(() => (touched.value && !validEmail.value ? 'Enter a complete email address.' : ''))

const MESSAGES: Record<EmailOutcome | 'check_unavailable', string> = {
  accepted: 'If this request can be processed, a confirmation email will arrive shortly. Use the link in it and the files follow. Check your spam folder too.',
  invalid: 'The server did not accept these details. Email delivery allows only letters, numbers and plain punctuation in the organization name, and plain addresses and links. Download the files instead.',
  rate_limited: 'Too many requests from this network today. Download the files instead.',
  check_failed: 'The abuse check did not pass. Reload the page and try again, or download the files instead.',
  unavailable: 'Email is unavailable right now. Download the files instead.',
  failed: 'The request did not go through. Download the files instead.',
  check_unavailable: 'The abuse check could not load, so email is unavailable. Download the files instead.',
}

async function openPanel(): Promise<void> {
  open.value = true
  await nextTick()
  try {
    const turnstile = await loadTurnstile()
    if (!widget.value) return
    widgetId = turnstile.render(widget.value, {
      sitekey: props.config.turnstileSiteKey,
      action: TURNSTILE_ACTION,
      callback: (value) => { token.value = value },
      'expired-callback': () => { token.value = '' },
      'error-callback': () => { token.value = '' },
    })
  } catch {
    outcome.value = 'check_unavailable'
  }
}

async function send(): Promise<void> {
  touched.value = true
  if (!validEmail.value || !token.value || sending.value) return
  sending.value = true
  outcome.value = ''
  const result = await requestEmailDelivery(props.config, {
    email: email.value,
    newsletter: newsletter.value,
    turnstileToken: token.value,
    honeypot: honeypot.value,
    configuration,
  })
  trackEmailRequest(result, newsletter.value)
  outcome.value = result
  sending.value = false
  // A check token works once; ask for a fresh one before any retry.
  token.value = ''
  window.turnstile?.reset(widgetId)
}
</script>

<template>
  <section class="email-artifacts" aria-labelledby="email-artifacts-heading">
    <div class="email-artifacts__intro">
      <p class="eyebrow">Optional</p>
      <h2 id="email-artifacts-heading">Email me these files</h2>
      <p>
        Get the same files by email. They are built in your browser; your answers are sent to
        our server only if you press Send here. Opening this box loads a Cloudflare script that
        protects the form from abuse.
      </p>
    </div>
    <AppButton v-if="!open" theme="transparent" @click="openPanel">Email me these files</AppButton>

    <form v-else class="email-artifacts__form" novalidate @submit.prevent="send">
      <label for="email-artifacts-address">Your email address</label>
      <TextInput
        id="email-artifacts-address"
        v-model="email"
        :allow-spaces="false"
        autocomplete="email"
        :error="emailError"
        placeholder="you@example.com"
        type="email"
        :valid="validEmail"
        @blur="touched = true"
      />
      <p class="email-artifacts__trap" aria-hidden="true">
        <label for="email-artifacts-company">Company website</label>
        <input id="email-artifacts-company" v-model="honeypot" type="text" tabindex="-1" autocomplete="off" />
      </p>
      <label class="email-artifacts__choice">
        <input v-model="newsletter" type="checkbox" />
        <span>Also add me to the disclose.io newsletter. Untick this if you only want the files.</span>
      </label>
      <p class="email-artifacts__notice">
        When you press Send, your answers and this address go to the Policymaker server, which
        emails a confirmation link to the address. Nothing is saved at that point: your answers
        travel inside the link, encrypted. When the link is used, the server rebuilds the files,
        emails them through Resend, and keeps the address and the date for 12 months. We do not
        store your answers; Resend, our mail provider, keeps a copy of the sent messages. If the
        newsletter box is ticked, confirming also adds the address to the disclose.io newsletter
        list. Every email has a link to delete or block your address.
      </p>
      <div ref="widget" class="email-artifacts__check" />
      <div class="email-artifacts__actions">
        <AppButton :disabled="!validEmail || !token || sending" type="submit">
          {{ sending ? 'Sending' : 'Send' }}
        </AppButton>
      </div>
    </form>
    <p class="email-artifacts__status" role="status" aria-live="polite">{{ outcome ? MESSAGES[outcome] : '' }}</p>
  </section>
</template>
