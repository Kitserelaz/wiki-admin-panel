<script lang="ts">
	import type { PageProps } from './$types';
	let { data, form }: PageProps = $props();
</script>

<svelte:head><title>Sign in · CloudWiki Admin</title></svelte:head>
<main class="login-shell">
	<section class="card login-card">
		<h1>CloudWiki</h1>

		{#if data.ssoTarget}
			<p class="context">Continue to <strong>{data.ssoTarget}</strong></p>
		{:else}
			<p class="context">Admin Panel</p>
		{/if}

		<p class="description">Sign in with an operator account or an allowlisted Discord account.</p>

		{#if data.localEnabled}
			<form class="credentials" method="POST">
				{#if data.returnTo}
					<input type="hidden" name="returnTo" value={data.returnTo} />
				{/if}
				<label class="field">
					<span>Username</span>
					<input name="username" autocomplete="username" required value={form?.username ?? ''} />
				</label>
				<label class="field">
					<span>Password</span>
					<input type="password" name="password" autocomplete="current-password" required />
				</label>
				{#if form?.error}
					<p class="error" role="alert">{form.error}</p>
				{/if}
				<button class="submit" type="submit">Sign in</button>
			</form>
		{:else}
			<p class="notice" role="status">Password sign-in is not configured.</p>
		{/if}

		{#if data.configured}
			<div class="divider"><span>or</span></div>
			<a
				class="discord-btn"
				href={data.returnTo ? `/auth/discord?returnTo=${encodeURIComponent(data.returnTo)}` : '/auth/discord'}
			>
				<svg width="22" height="17" viewBox="0 0 127.14 96.36" fill="currentColor" aria-hidden="true">
					<path d="M107.7,8.07A105.15,105.15,0,0,0,81.47,0a72.06,72.06,0,0,0-3.36,6.83A97.68,97.68,0,0,0,49,6.83,72.37,72.37,0,0,0,45.64,0,105.89,105.89,0,0,0,19.39,8.09C2.79,32.65-1.71,56.6.54,80.21h0A105.73,105.73,0,0,0,32.71,96.36,77.7,77.7,0,0,0,39.6,85.25a68.42,68.42,0,0,1-10.85-5.18c.91-.66,1.8-1.34,2.66-2a75.57,75.57,0,0,0,64.32,0c.87.71,1.76,1.39,2.66,2a68.68,68.68,0,0,1-10.87,5.19,77,77,0,0,0,6.89,11.1A105.25,105.25,0,0,0,126.6,80.22h0C129.24,52.84,122.09,29.11,107.7,8.07ZM42.45,65.69C36.18,65.69,31,60,31,53s5-12.74,11.43-12.74S54,46,53.89,53,48.84,65.69,42.45,65.69Zm42.24,0C78.41,65.69,73.25,60,73.25,53s5-12.74,11.44-12.74S96.23,46,96.12,53,91.08,65.69,84.69,65.69Z" />
				</svg>
				<span>Sign in with Discord</span>
			</a>
		{:else}
			<p class="notice" role="status">Discord sign-in is awaiting operator configuration.</p>
		{/if}
	</section>
</main>

<style>
	.login-shell {
		min-height: 100dvh;
		display: grid;
		place-items: center;
		padding: 1.5rem;
	}
	.login-card {
		width: min(100%, 30rem);
		padding: 2.75rem;
	}
	h1 {
		font-size: 2.15rem;
		margin-bottom: .5rem;
	}
	.context {
		margin: 0 0 1.35rem;
		font-size: 1.125rem;
		color: var(--text);
	}
	.context strong {
		color: var(--accent);
		font-weight: 550;
	}
	.description {
		margin: 0 0 2rem;
		color: var(--muted);
		font-size: 1rem;
	}
	.credentials {
		display: grid;
		gap: 1rem;
	}
	.field {
		display: grid;
		gap: .35rem;
		color: var(--muted);
		font-size: .875rem;
	}
	.field input {
		width: 100%;
		padding: .7rem .8rem;
		background: #0f1113;
		border: 1px solid var(--border);
		border-radius: 5px;
		color: var(--text);
		font: inherit;
	}
	.field input:hover {
		border-color: #464c53;
	}
	.error {
		margin: 0;
		color: #e5aaa5;
		font-size: .875rem;
	}
	.submit {
		padding: .8rem 1.25rem;
		background: var(--accent);
		border: 1px solid var(--accent);
		border-radius: 5px;
		color: #111315;
		font-size: 1rem;
		font-weight: 600;
		cursor: pointer;
	}
	.submit:hover {
		background: #b6e3d6;
	}
	.divider {
		display: flex;
		align-items: center;
		gap: .75rem;
		margin: 1.5rem 0;
		color: var(--muted);
		font-size: .8rem;
		letter-spacing: .08em;
		text-transform: uppercase;
	}
	.divider::before,
	.divider::after {
		content: '';
		flex: 1;
		height: 1px;
		background: var(--border);
	}
	.discord-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: .75rem;
		width: 100%;
		padding: .95rem 1.25rem;
		background: #22262b;
		border: 1px solid var(--border);
		border-radius: 5px;
		font-size: 1.0625rem;
		font-weight: 500;
		text-decoration: none;
		transition: background .15s ease, border-color .15s ease;
	}
	.discord-btn:hover {
		background: #2a2f35;
		border-color: #464c53;
	}
</style>
