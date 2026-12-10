<script lang="ts">
  import { playPaperSound } from "../lib/paper-sounds";
  let {
    label,
    checked,
    disabled = false,
    onchange,
  }: {
    label: string;
    checked: boolean;
    disabled?: boolean;
    onchange: (value: boolean) => void;
  } = $props();
</script>

<button
  type="button"
  class="switch"
  role="switch"
  aria-label={label}
  title={label}
  aria-checked={checked}
  {disabled}
  onclick={() => {
    const next = !checked;
    playPaperSound(next ? "switch-on" : "switch-off");
    onchange(next);
  }}><span aria-hidden="true"></span></button
>
