// On-device LLM layer for bb01.html, on Chrome's built-in Prompt API.
// Docs: https://developer.chrome.com/docs/ai/prompt-api  (desktop Chrome 148+, no phones, no web workers)
//
// Two jobs:
//   1. Load the model and report its status, which the battery in the header shows.
//   2. ask(gate, input): send one gate's request and hand back { title, text, source }.
// When there is no model to ask, ask() hands back a sample reply instead, so the game always plays
// through. `source` says which one it was: 'model' or 'sample'.
(function () {
  // Set to false to get sample replies only. The battery still shows the real status.
  const LIVE = true;
  const TIMEOUT = 90000; // ms to wait for a reply before falling back to a sample

  // –– Loading the model ––
  // availability() and create() must be given the same options. Audio needs a GPU, so not every
  // machine that runs the model can listen; those load it for text alone.
  const TEXT = {
    expectedInputs: [{ type: 'text', languages: ['en'] }],
    expectedOutputs: [{ type: 'text', languages: ['en'] }],
  };
  const TEXT_AND_AUDIO = { ...TEXT, expectedInputs: [...TEXT.expectedInputs, { type: 'audio' }] };

  let options = null;   // whichever of the two this machine supports
  let base = null;      // stays open so the model stays in memory
  let onStatus = () => {};

  // state: 'checking', 'empty' (not downloaded yet), 'loading', 'ready' or 'error'
  // progress: 0 to 1, how much of the download is done
  // canLoad: whether calling load() could help
  const status = { state: 'checking', progress: 0, detail: '', canLoad: false };
  function setStatus(state, progress = 0, detail = '') {
    const canLoad = Boolean(options) && (state === 'empty' || state === 'error');
    Object.assign(status, { state, progress, detail, canLoad });
    onStatus(status);
  }

  // Everything here goes to the console as '[bb01] …'. The model runs inside the browser, so none of
  // it ever shows up in the Network tab.
  async function check() {
    if (!('LanguageModel' in window)) {
      console.warn('[bb01] no Prompt API: window.LanguageModel is missing. It needs desktop Chrome 148 or later, on https or localhost.');
      setStatus('error', 0, 'this browser has no Prompt API');
      return;
    }
    try {
      for (const candidate of [TEXT_AND_AUDIO, TEXT]) {
        const availability = await LanguageModel.availability(candidate);
        console.info(`[bb01] model for ${candidate === TEXT ? 'text only' : 'text and audio'}: ${availability}`);
        if (availability === 'unavailable') continue;
        options = candidate;
        // Already on this computer: load it now. If not, create() would download several GB and needs
        // a click first, so wait for the player to press the battery.
        if (availability === 'available') {
          await load();
        } else {
          console.warn('[bb01] the model is not ready on this computer yet. Click the battery to download it.');
          setStatus('empty');
        }
        return;
      }
      console.warn('[bb01] Chrome says this computer or profile can\'t run the model. chrome://on-device-internals has the details.');
      setStatus('error', 0, "this computer can't run the model");
    } catch (error) {
      fail(error);
    }
  }

  // Call this straight from a click: a first download is only allowed after one.
  async function load() {
    if (!options || status.state === 'loading' || status.state === 'ready') return;
    setStatus('loading');
    console.info('[bb01] loading the model…');
    try {
      base = await LanguageModel.create({
        ...options,
        monitor(m) {
          m.addEventListener('downloadprogress', e => {
            if (status.state === 'loading') setStatus('loading', e.loaded);
          });
        },
      });
      setStatus('ready', 1);
      console.info('[bb01] the model is loaded');
    } catch (error) {
      fail(error);
    }
  }

  function fail(error) {
    console.warn('[bb01] the Prompt API failed', error);
    setStatus('error', 0, 'the model ran into a problem');
  }

  // –– The five requests ––
  const MOODS = ['wind', 'earth', 'solar', 'greener'];

  // Passed as responseConstraint, so replies always parse. The title is what gate 5 passes on.
  const READING = {
    type: 'object',
    properties: {
      title: { type: 'string', maxLength: 32 },
      text: { type: 'string', maxLength: 600 },
    },
    required: ['title', 'text'],
    additionalProperties: false,
  };
  const TITLE_RULE = 'The title is two to four plain lowercase words that name your answer.';

  const PERSONAS = {
    top: 'an exhausted California lumberjack in 1893 working for the railroad',
    bottom: 'an anthropomorphic wind turbine version of lindsay lohan',
  };

  // system: who the model is for this request
  // build(input): what it is asked, as a string or a list of text and audio parts
  // sample(input): what stands in for the reply when there is no model
  const REQUESTS = {
    // input: { colors: ['deep teal (#1f7a7a)', …] }
    colors: {
      system: 'You read colors as moods for a player of a small browser game.',
      build: ({ colors }) =>
        `The player picked these two colors: ${colors.join(' and ')}.\n`
        + 'Interpret the pair as a mood, then answer with the one word that fits that mood best:\n'
        + 'wind (restless, airy, moving), earth (grounded, heavy, calm), solar (warm, bright, driven) or greener (hopeful, growing, fresh).',
      constraint: { type: 'string', enum: MOODS },
      parse: word => ({ title: word, text: word }),
      sample: () => pick(MOODS.map(word => ({ title: word, text: word }))),
    },

    // input: { url }, an audio file of 30 seconds or less
    sound: {
      system: 'You listen to short pieces of music for a player of a small browser game.',
      build: async ({ url }) => [
        { type: 'text', value: `The player chose this 30 second piece of music. Interpret it: what it sounds like, how it feels, and what choosing it says about them. Two or three sentences. ${TITLE_RULE}` },
        { type: 'audio', value: await readAudio(url) },
      ],
      constraint: READING,
      needsAudio: true,
      sample: () => pick([
        { title: 'salt air low end', text: 'Heavy drums under something bright and coastal. It moves like a train that knows where the beach is. Whoever picked it would rather arrive loud than early.' },
        { title: 'last train static', text: 'A voice pushing against the beat, with the city still humming behind it. It feels like the ride home after a very good night. You trust momentum more than plans.' },
        { title: 'boardwalk voltage', text: 'All pulse and grin, with a little rust on the edges. It sounds like neon coming on one tube at a time. You picked the one that leaned forward.' },
      ]),
    },

    // input: { url, title }
    website: {
      system: 'You are a poet who only writes haiku.',
      // The model can't open web addresses itself, so the page's words go along with its URL.
      build: async ({ url, title }) =>
        `Read this website, then write one haiku about it: three lines of five, seven and five syllables, with line breaks between them. ${TITLE_RULE}\n\n`
        + `URL: ${url}\nPage title: ${title}\nPage text:\n${await readPage(url)}`,
      constraint: READING,
      sample: () => pick([
        { title: 'blue link evening', text: 'old links glowing blue\nsomeone left the porch light on\nthe whole web walks home' },
        { title: 'turbine weather', text: 'white blades comb the sky\na page loads slower than wind\ngrass does not mind it' },
        { title: 'hand built sun', text: 'one page, made by hand\nwarm as a window at noon\nno one is tracking' },
      ]),
    },

    // input: { choices: ['money', 'moon', 'whale'] }
    moral: {
      system: 'You are an oracle who reads choices the way others read tarot cards. You speak in calm, vivid images and always look toward what is coming.',
      build: ({ choices: [first, second, third] }) =>
        'Three cards were turned, each a choice the player made:\n'
        + `1. money or contentment: they chose ${first}\n2. moon or sun: they chose ${second}\n3. whale or shark: they chose ${third}\n`
        + `Interpret the three together as one tarot spread and give a vision of their future, in three or four sentences. ${TITLE_RULE}`,
      constraint: READING,
      sample: ({ choices: [first, second, third] }) => ({
        title: `the ${second} and the ${third}`,
        text: `The first card is ${first}, and it is already behind you. The ${second} rises over deep water, and under it a ${third} turns to look your way. Before the season changes you will be asked to follow something larger than you. Go slowly, and go.`,
      }),
    },

    // input: { goal: 'top' or 'bottom', titles: ['solar', …] }
    summary: {
      system: ({ goal }) =>
        `You are ${PERSONAS[goal]}. Stay in character the whole time: their voice, their worries, their world. This is a playful reading in a game, not a diagnosis, so be kind and never give medical advice.`,
      build: ({ titles }) =>
        `A stranger has just walked through your world. Along the way they were given these readings, in order: ${titles.map(title => `"${title}"`).join(', ')}.\n`
        + 'Explain their psychological state of mind to them in exactly two paragraphs of three or four sentences each. Call them "you", and refer to the readings. Plain text only, no headings or lists.',
      parse: text => ({ title: 'your state of mind', text }),
      sample: ({ goal, titles }) => ({ title: 'your state of mind', text: SAMPLE_SUMMARIES[goal](titles) }),
    },
  };

  const SAMPLE_SUMMARIES = {
    top: ([color, sound, site, oracle]) =>
      `Sit down, friend, I been on my feet since four and the railroad wants two hundred more ties by Sunday. I seen your kind come through camp before. You got "${color}" written all over you, and a head full of "${sound}", which tells me you ain't slept right but you ain't sorry about it neither. That's a mind that keeps swinging after the tree is down.\n\n`
      + `Now, "${site}" I don't rightly understand, but you stopped to look at it, and most folks don't stop. And "${oracle}", well, my grandmother talked like that, and she was right about the winter of '71. You're restless on top and steady underneath, same as good redwood. Get some rest. One of us ought to.`,
    bottom: ([color, sound, site, oracle]) =>
      `Okay, hi, sorry, I was mid-spin. So I'm looking at you from two hundred and sixty feet up and the first thing I'm getting is "${color}", which, honestly, iconic. Then "${sound}" comes in and I'm like, oh, this person feels everything at once and calls it a playlist. You're not scattered, babe, you're variable output.\n\n`
      + `And then you went and picked "${site}", so there's a soft side, and we love her. "${oracle}" is the part I'd actually listen to, because it means you already know which way the wind is going and you're pretending to check. Turn into it. That's literally my whole career, and look at me, I'm powering a town.`,
  };

  // A page's own words, without the site menus, dialogs and scripts around them.
  async function readPage(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    page.querySelectorAll('script, style, svg, header, .modal-overlay, dialog, [hidden]').forEach(el => el.remove());
    return page.body.textContent.replace(/\s+/g, ' ').trim().slice(0, 4000);
  }

  async function readAudio(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    // decodes to 16 kHz, which is plenty for this and keeps the request small
    return new OfflineAudioContext(1, 1, 16000).decodeAudioData(await response.arrayBuffer());
  }

  // –– Asking ––
  // onText(text) is called with the reply so far while a plain text reply is being written.
  // Never rejects: any problem ends in a sample reply.
  async function ask(name, input, onText) {
    const request = REQUESTS[name];
    if (LIVE && base && (!request.needsAudio || options === TEXT_AND_AUDIO)) {
      let session = null, content = null;
      try {
        const signal = AbortSignal.timeout(TIMEOUT);
        const system = typeof request.system === 'function' ? request.system(input) : request.system;
        content = await request.build(input);
        console.info(`[bb01] ${name} request`, { system, content });
        // The model is already in memory, so a session per request is quick, and each gets its own role.
        session = await LanguageModel.create({
          ...options, signal, initialPrompts: [{ role: 'system', content: system }],
        });
        const messages = [{ role: 'user', content }];
        let reply = '';
        if (request.constraint) {
          reply = JSON.parse(await session.prompt(messages, { signal, responseConstraint: request.constraint }));
        } else {
          for await (const chunk of session.promptStreaming(messages, { signal })) {
            reply += chunk;
            if (onText) onText(reply);
          }
          if (!reply.trim()) throw new Error('empty reply');
        }
        const result = request.parse ? request.parse(reply) : reply;
        console.info(`[bb01] ${name} reply`, result);
        if (status.state === 'error') setStatus('ready', 1);
        return { ...result, source: 'model' };
      } catch (error) {
        console.warn(`[bb01] ${name} request failed, using a sample reply`, error);
        // Slow replies and pages that didn't open aren't the model's fault.
        if (content && error.name !== 'TimeoutError') setStatus('error', 0, 'the model ran into a problem');
      } finally {
        if (session) session.destroy();
      }
    } else {
      const why = !LIVE ? 'LIVE is false' : !base ? `the model isn't loaded (battery: ${status.state})` : "this model can't listen to audio";
      console.warn(`[bb01] ${name}: no request sent, using a sample reply because ${why}`);
    }
    await new Promise(resolve => setTimeout(resolve, 900)); // roughly how long a short reply takes
    return { ...request.sample(input), source: 'sample' };
  }

  function pick(list) {
    return list[Math.floor(Math.random() * list.length)];
  }

  window.bb01Llm = {
    LIVE, PERSONAS, load, ask,
    // Calls back now and whenever the model's status changes.
    watch(callback) {
      onStatus = callback;
      callback(status);
      return check();
    },
  };
})();
