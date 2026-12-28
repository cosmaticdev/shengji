/**
 * Browser runner for Shengji-Bot models: takes over an AI slot over the game
 * websocket and plays it live, entirely in the host's browser. The server
 * only stores the slot's model id; every decision happens here. External
 * slots are driven by their own agents over the same websocket.
 * One RoundView persists across the whole game; each state updates the
 * authoritative fields in place while the cumulative card-memory trackers
 * (seen, by, known, voids, nopair) are applied incrementally.
 */

import { ShengjiBotModel, padModelToCurrent } from "./net";
import {
  RoundView,
  emptyRoundView,
  cardCharToId,
  cardIdToChar,
  cardsFromChars,
  parseTrump,
  rankStringToInt,
  computeTrick,
  applyPlayTrackers,
  computeDeck,
} from "./round";
import {
  Format,
  emptyFormat,
  formatFromPlay,
  Trump,
  cardPoints,
  NCARD,
  MAXN,
} from "./rules";
import {
  HouseSettings,
  computeScale,
  houseFromSettings,
  policyFromHouse,
} from "./house";
import {
  choosePlay,
  chooseBid,
  chooseBury,
  chooseCall,
  bidOptions,
  Rng,
} from "./agent";

// ------------------------------------------------------------- server state types

interface ServerPlayer {
  id: number;
  name: string;
  level: string;
  ai?: unknown;
}

interface Propagated {
  players: ServerPlayer[];
  landlord: number | null;
  num_decks: number;
  game_mode: unknown;
  [key: string]: unknown;
}

interface BidEntry {
  id: number;
  card: string;
  count: number;
  epoch: number;
}

interface PlayedCards {
  id: number;
  cards: string[];
  bad_throw_cards: string[];
  better_player: number | null;
}

interface TrickState {
  player_queue: number[];
  played_cards: PlayedCards[];
  current_winner: number | null;
}

interface DrawState {
  num_decks: number;
  game_mode: unknown;
  deck: string[];
  propagated: Propagated;
  hands: { hands: Record<string, Record<string, number>>; trump: unknown };
  bids: BidEntry[];
  autobid: BidEntry | null;
  position: number;
  kitty: string[];
  level: string | null;
}

interface ExchangeState {
  propagated: Propagated;
  num_decks: number;
  game_mode: unknown;
  hands: { hands: Record<string, Record<string, number>>; trump: unknown };
  kitty: string[];
  kitty_size: number;
  landlord: number;
  trump: unknown;
  exchanger: number;
  finalized: boolean;
  kitty_taken: boolean;
  bids: BidEntry[];
}

interface PlayState {
  num_decks: number;
  game_mode: unknown;
  propagated: Propagated;
  hands: { hands: Record<string, Record<string, number>>; trump: unknown };
  points: Record<string, string[]>;
  penalties: Record<string, number>;
  kitty: string[];
  landlord: number;
  landlords_team: number[];
  trump: unknown;
  trick: TrickState;
  last_trick: TrickState | null;
  game_ended_early: boolean;
}

type GameState =
  | { Initialize: { propagated: Propagated } }
  | { Draw: DrawState }
  | { Exchange: ExchangeState }
  | { Play: PlayState };

/**
 * The decision-making policy for a slot. Shengji-Bot networks and the
 * heuristic AiWeights models both implement this, so the websocket session
 * logic is shared.
 */
export interface SlotPolicy {
  choosePlay(R: RoundView, seat: number): number[];
  chooseBid(R: RoundView, seat: number): { card: number; count: number } | null;
  chooseBury(R: RoundView): number;
  chooseFriends(
    R: RoundView,
    remaining: number,
  ): { card: number; skip: number }[];
}

/**
 * Policy backed by a Shengji-Bot value network. The model is padded to the
 * current feature format here (model.py's add_inputs, net.ts's
 * padModelToCurrent) so every caller — built-in levels, uploaded npz files and
 * tests — runs it together with the format-5 encoders, exactly as the
 * reference engine does when it loads an older file. modelFromNpz deliberately
 * does not pad, so load-time tests see the file as written.
 */
export function shengjiBotPolicy(model: ShengjiBotModel): SlotPolicy {
  const padded = padModelToCurrent(model);
  // One RNG per policy (per slot per game) feeds the look-ahead search's world
  // sampling, as the engine's Player holds one Rng across its decisions.
  const rng = new Rng(Math.floor(Math.random() * 2 ** 31));
  return {
    choosePlay: (R, seat) => choosePlay(R, padded, seat, 0, rng),
    chooseBid: (R, seat) => chooseBid(R, padded, seat),
    chooseBury: (R) => chooseBury(R, padded),
    chooseFriends: (R, remaining) => {
      const out: { card: number; skip: number }[] = [];
      // Work on a scratch copy so each choice sees the previous calls.
      const scratch: RoundView = {
        ...R,
        fcard: R.fcard.slice(),
        fskip: R.fskip.slice(),
        fseat: R.fseat.slice(),
      };
      for (let i = 0; i < remaining; i++) {
        const choice = chooseCall(scratch, padded);
        out.push(choice);
        scratch.fcard.push(choice.card);
        scratch.fskip.push(choice.skip);
        scratch.fseat.push(-1);
        scratch.called += 1;
      }
      return out;
    },
  };
}

export interface RunnerOptions {
  wsUrl: string;
  roomName: string;
  /** The slot's player name; the runner takes over this slot. */
  playerName: string;
  /** Shengji-Bot model to drive the slot with (or pass `policy`). */
  model?: ShengjiBotModel;
  /** Custom policy (takes precedence over `model`). */
  policy?: SlotPolicy;
  onLog?: (message: string) => void;
  onStatus?: (status: string) => void;
}

const SLOW_ACTION_DELAY_MS = 2000;
/** Pause between the bot deciding on a play and making it. */
const MOVE_DELAY_MS = 1500;
/**
 * How long the draw phase may sit with an empty deck and no bids before the
 * first browser-AI slot force-bids to break the deadlock (the server waits
 * indefinitely otherwise). Mirrors the retired server-side AI driver.
 */
const FORCE_BID_STABLE_MS = 6000;

interface FriendInfo {
  card: string;
  skip: number;
  initial_skip: number;
  player_id: number | null;
}

function gameModeInfo(gameMode: unknown): {
  ff: boolean;
  numFriends: number;
  friends: FriendInfo[];
} {
  if (
    gameMode &&
    typeof gameMode === "object" &&
    "FindingFriends" in (gameMode as object)
  ) {
    const ff = (
      gameMode as {
        FindingFriends: { num_friends: number; friends: FriendInfo[] };
      }
    ).FindingFriends;
    return { ff: true, numFriends: ff.num_friends, friends: ff.friends ?? [] };
  }
  return { ff: false, numFriends: 0, friends: [] };
}

export class SlotRunner {
  private opts: RunnerOptions;
  private policy: SlotPolicy;
  private ws: WebSocket | null = null;
  private stopped = false;
  private myId: number | null = null;
  private mySeat = -1;
  private players: ServerPlayer[] = [];
  private view: RoundView = emptyRoundView();
  private viewStarted = false;
  /**
   * Whether this round's landlord is decided by bidding (game.pyx's
   * open_seat, latched at round_init and never cleared within the round).
   * False when joining mid-round, where the round's start was not seen.
   */
  private openingRound = false;
  private prevPlayed: PlayedCards[] = [];
  private prevBidCount = 0;
  private lastActionAt = 0;
  private pendingAction: ReturnType<typeof setTimeout> | null = null;
  /** A decided play waiting out the move delay; cancelled by fresh states. */
  private pendingDecision: ReturnType<typeof setTimeout> | null = null;
  /** Timer for the no-bid deadlock breaker (see updateForceBidTimer). */
  private forceBidTimer: ReturnType<typeof setTimeout> | null = null;
  /** Kind of the last action sent, for error recovery. */
  private lastActionKind: "play" | "bid" | "bury" | "other" = "other";
  /** Set when the server rejected a bid; stop bidding for this game. */
  private bidFailed = false;
  /** Fallback retries after rejected plays/buries (reset on each state). */
  private fallbackRetries = 0;

  constructor(opts: RunnerOptions) {
    this.opts = opts;
    if (opts.policy !== undefined) {
      this.policy = opts.policy;
    } else if (opts.model !== undefined) {
      this.policy = shengjiBotPolicy(opts.model);
    } else {
      throw new Error("a runner needs a model or a policy");
    }
  }

  private log(message: string): void {
    this.opts.onLog?.(message);
  }

  start(): void {
    this.stopped = false;
    const ws = new WebSocket(this.opts.wsUrl);
    this.ws = ws;
    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          room_name: this.opts.roomName,
          name: this.opts.playerName,
          disable_compression: true,
        }),
      );
      this.opts.onStatus?.("connected");
    });
    ws.addEventListener("message", (ev) => {
      void this.onMessage(ev);
    });
    ws.addEventListener("close", () => {
      this.opts.onStatus?.("disconnected");
      if (!this.stopped) {
        this.log("websocket closed; runner stopping");
        this.stop();
      }
    });
    ws.addEventListener("error", () => {
      this.opts.onStatus?.("error");
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.pendingAction) {
      clearTimeout(this.pendingAction);
      this.pendingAction = null;
    }
    if (this.pendingDecision) {
      clearTimeout(this.pendingDecision);
      this.pendingDecision = null;
    }
    this.clearForceBidTimer();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.opts.onStatus?.("stopped");
  }

  private async onMessage(ev: MessageEvent): Promise<void> {
    let text: string;
    if (typeof ev.data === "string") {
      text = ev.data;
    } else if (ev.data instanceof Blob) {
      text = await ev.data.text();
    } else {
      text = String(ev.data);
    }
    let msg: { State?: { state: GameState }; Error?: string };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.Error) {
      this.log(`server error: ${msg.Error}`);
      this.onActionError(msg.Error);
      return;
    }
    if (!msg.State) return;
    // A fresh state invalidates a pending decision: the situation changed,
    // so re-decide on the new state rather than sending a stale play.
    if (this.pendingDecision) {
      clearTimeout(this.pendingDecision);
      this.pendingDecision = null;
    }
    // A fresh state means the previous action (if any) was accepted.
    this.fallbackRetries = 0;
    const state = msg.State.state;
    try {
      if ("Initialize" in state) this.onInitialize(state.Initialize.propagated);
      else if ("Draw" in state) this.onDraw(state.Draw);
      else if ("Exchange" in state) this.onExchange(state.Exchange);
      else if ("Play" in state) this.onPlay(state.Play);
    } catch (e) {
      this.log(`runner error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ------------------------------------------------------------- phase handling

  private syncPlayers(propagated: Propagated): void {
    this.players = propagated.players;
    if (this.myId === null) {
      const me = propagated.players.find(
        (p) => p.name === this.opts.playerName,
      );
      if (me) {
        this.myId = me.id;
        this.log(`took over slot as player ${me.id}`);
      }
    }
    this.mySeat = this.players.findIndex((p) => p.id === this.myId);
  }

  private ensureView(
    propagated: Propagated,
    numDecks: number,
    gameMode: unknown,
  ): RoundView {
    if (!this.viewStarted) {
      const R = emptyRoundView();
      const mode = gameModeInfo(gameMode);
      R.n = propagated.players.length;
      R.d = numDecks;
      R.ff = mode.ff;
      R.ncards = NCARD * numDecks;
      R.nf = mode.numFriends;
      for (let s = 0; s < 8; s++) {
        R.hand[s] = new Uint8Array(NCARD);
        R.by[s] = new Uint8Array(NCARD);
        R.known[s] = new Uint8Array(NCARD);
        R.voids[s] = new Int8Array(5);
        R.nopair[s] = new Int8Array(5);
      }
      R.plays = Array.from({ length: 8 }, () => []);
      this.view = R;
      this.viewStarted = true;
    }
    const R = this.view;
    R.n = propagated.players.length;
    R.d = numDecks;
    R.ncards = NCARD * numDecks;
    this.syncHouse(R, propagated, numDecks);
    return R;
  }

  /**
   * Populates the format-5 foundation fields from the server's propagated
   * settings: the house rules, the scale they imply, the decks they deal and
   * each seat's rank. Called on every state, so a settings change mid-game is
   * picked up. The deck is rebuilt again by the phase handlers once they have
   * read the landlord, because _make_deck's kitty evening depends on it.
   */
  private syncHouse(
    R: RoundView,
    propagated: Propagated,
    numDecks: number,
  ): void {
    const settings = propagated as unknown as HouseSettings;
    R.H = houseFromSettings(settings, numDecks);
    R.S = computeScale(R.H, numDecks);
    // The online game lets a bid be repeated endlessly (game.pyx sets loose).
    R.loose = true;
    for (let s = 0; s < R.n && s < MAXN; s++) {
      R.ranks[s] = this.seatRank(propagated.players[s]?.level, R.rank);
    }
    this.syncDeck(R);
  }

  /** A seat's rank from its level string, falling back to the round's rank. */
  private seatRank(level: unknown, fallback: number): number {
    if (typeof level !== "string") return fallback;
    try {
      return rankStringToInt(level);
    } catch {
      return fallback;
    }
  }

  /** Rebuilds copies/ncards/total from the house, as game.pyx's _make_deck. */
  private syncDeck(R: RoundView): void {
    const shape = computeDeck(R.H, R.d, R.n, R.ranks, R.landlord);
    if (!shape) {
      // The house does not fit this table; fall back to full decks rather than
      // leave stale counts in the view the encoders read.
      R.copies.fill(R.d);
      R.ncards = NCARD * R.d;
      let total = 0;
      for (let c = 0; c < NCARD; c++) total += R.copies[c] * cardPoints(c);
      R.total = total;
      return;
    }
    R.copies = shape.copies;
    R.ncards = shape.ncards;
    R.total = shape.total;
  }

  private onInitialize(propagated: Propagated): void {
    this.syncPlayers(propagated);
    this.bidFailed = false;
    this.fallbackRetries = 0;
    this.clearForceBidTimer();
    // A new game: reset all cumulative memory.
    this.viewStarted = false;
    this.openingRound = false;
    this.prevPlayed = [];
    this.prevBidCount = 0;
  }

  private handFromState(
    hands: Record<string, Record<string, number>>,
    id: number,
  ): { counts: Uint8Array; total: number } {
    const counts = new Uint8Array(NCARD);
    const entry = hands[String(id)] ?? {};
    let total = 0;
    for (const [ch, n] of Object.entries(entry)) {
      const cardId = cardCharToId(ch);
      if (cardId < 0) {
        total += n; // redaction placeholder: unknown cards
        continue;
      }
      counts[cardId] = n;
      total += n;
    }
    return { counts, total };
  }

  private updateHands(
    R: RoundView,
    hands: Record<string, Record<string, number>>,
  ): void {
    for (let s = 0; s < R.n; s++) {
      const id = this.players[s].id;
      const h = this.handFromState(hands, id);
      R.hn[s] = h.total;
      if (id === this.myId) R.hand[s] = h.counts;
    }
  }

  private onDraw(state: DrawState): void {
    this.syncPlayers(state.propagated);
    if (this.myId === null || this.mySeat < 0) return;
    const roundStart = !this.viewStarted;
    const R = this.ensureView(
      state.propagated,
      state.num_decks,
      state.game_mode,
    );
    R.phase = "draw";
    const level = state.level ?? this.players[this.mySeat]?.level ?? "2";
    R.rank = rankStringToInt(level);
    R.T = new Trump(R.rank, -1, policyFromHouse(R.H));
    R.ksize = state.kitty.length;
    R.turn = state.position; // index into players
    R.landlord =
      state.propagated.landlord === null
        ? -1
        : this.players.findIndex((p) => p.id === state.propagated.landlord);
    // open_seat is a round-level constant in the engine: true when the round
    // started with the landlord undecided (bidding decides), and it stays
    // true after the bid settles. Latch it at the round's first draw state.
    if (roundStart) {
      this.openingRound = R.landlord < 0;
    }
    R.openSeat = this.openingRound;
    // The landlord is known now, so the deck can be rebuilt with it.
    this.syncDeck(R);
    R.drawn = R.ncards - R.ksize - state.deck.length;
    this.updateHands(R, state.hands.hands);
    this.applyBids(R, state.bids);

    const deckEmpty = state.deck.length === 0;
    // Draw when it is our turn; bidding is evaluated on the next state, once
    // the drawn card is in hand.
    if (!deckEmpty && state.position === this.mySeat) {
      this.sendAction("DrawCard", "other");
      return;
    }
    // Live bidding: on every draw state the model may bid with the cards it
    // currently holds — including a card it just drew — or choose to pass
    // (chooseBid returns null). Previously this only ran at deck-empty.
    const alreadyBid = state.bids.some((b) => b.id === this.myId);
    if (!alreadyBid && !state.autobid && !this.bidFailed) {
      const options = bidOptions(R, this.mySeat);
      if (options.length > 0) {
        const choice = this.policy.chooseBid(R, this.mySeat);
        if (choice) {
          this.sendAction(
            { Bid: [cardIdToChar(choice.card), choice.count] },
            "bid",
          );
          return;
        }
      }
    }
    if (!deckEmpty) {
      this.updateForceBidTimer(state, false);
      return;
    }
    // Advance to the exchange phase if we are the landlord-to-be.
    if (this.landlordToBeSeat(state) === this.mySeat) {
      this.updateForceBidTimer(state, false);
      this.sendActionSlow("PickUpKitty");
      return;
    }
    // Nobody bid and we are the set landlord: reveal to force an autobid.
    if (
      state.bids.length === 0 &&
      !state.autobid &&
      state.propagated.landlord === this.myId
    ) {
      this.updateForceBidTimer(state, false);
      this.sendActionSlow("RevealCard");
      return;
    }
    // Deck empty, nobody bid, no landlord: the server waits indefinitely.
    // Arm the deadlock breaker (only the first browser-AI slot acts).
    this.updateForceBidTimer(state, true);
  }

  private clearForceBidTimer(): void {
    if (this.forceBidTimer) {
      clearTimeout(this.forceBidTimer);
      this.forceBidTimer = null;
    }
  }

  /**
   * Arms or disarms the no-bid deadlock breaker. When the deck is empty and
   * nobody has bid (and no landlord is set), the server waits forever; the
   * first browser-AI slot in player order places a minimal bid after
   * FORCE_BID_STABLE_MS. Any state that ends the deadlock disarms it.
   */
  private updateForceBidTimer(state: DrawState, arm: boolean): void {
    const deadlock =
      arm &&
      state.deck.length === 0 &&
      state.bids.length === 0 &&
      !state.autobid &&
      (state.propagated.landlord === null ||
        state.propagated.landlord === undefined);
    if (!deadlock) {
      this.clearForceBidTimer();
      return;
    }
    if (this.forceBidTimer || !this.isFirstBrowserAiSlot()) return;
    this.forceBidTimer = setTimeout(() => {
      this.forceBidTimer = null;
      // Any state since arming would have disarmed the timer, so the
      // deadlock still holds; just confirm we are still in the draw phase.
      if (this.stopped || this.view.phase !== "draw") return;
      const options = bidOptions(this.view, this.mySeat);
      if (options.length === 0) return;
      const o = options[0];
      this.log(
        "no bids after " +
          FORCE_BID_STABLE_MS +
          "ms; force-bidding to break the deadlock",
      );
      this.sendAction({ Bid: [cardIdToChar(o.card), o.count] }, "bid");
    }, FORCE_BID_STABLE_MS);
  }

  private landlordToBeSeat(state: DrawState): number {
    if (
      state.propagated.landlord !== null &&
      state.propagated.landlord !== undefined
    ) {
      return this.players.findIndex((p) => p.id === state.propagated.landlord);
    }
    if (state.bids.length > 0) {
      const top = state.bids[state.bids.length - 1];
      return this.players.findIndex((p) => p.id === top.id);
    }
    return -1;
  }

  private applyBids(R: RoundView, bids: BidEntry[]): void {
    if (bids.length < this.prevBidCount) {
      // Bid takeback: bid-derived knowledge cannot be rebuilt exactly.
      for (let s = 0; s < R.n; s++) R.known[s].fill(0);
    }
    for (let i = this.prevBidCount; i < bids.length; i++) {
      const b = bids[i];
      const seat = this.players.findIndex((p) => p.id === b.id);
      const card = cardCharToId(b.card);
      if (seat >= 0 && card >= 0) {
        R.known[seat][card] = Math.max(R.known[seat][card], b.count);
      }
    }
    this.prevBidCount = bids.length;
    // Each seat's last bid (game.pyx's bade/bade_n), rebuilt from the full
    // list so a takeback cannot leave stale entries; passes record nothing.
    R.bade.fill(-1);
    R.badeN.fill(0);
    for (let i = 0; i < bids.length; i++) {
      const b = bids[i];
      const seat = this.players.findIndex((p) => p.id === b.id);
      const card = cardCharToId(b.card);
      if (seat >= 0 && card >= 0 && b.count > 0) {
        R.bade[seat] = card;
        R.badeN[seat] = b.count;
      }
    }
    if (bids.length > 0) {
      const top = bids[bids.length - 1];
      R.bid = {
        seat: this.players.findIndex((p) => p.id === top.id),
        card: cardCharToId(top.card),
        count: top.count,
      };
    } else {
      R.bid = { seat: -1, card: 0, count: 0 };
    }
  }

  private onExchange(state: ExchangeState): void {
    this.syncPlayers(state.propagated);
    if (this.myId === null || this.mySeat < 0) return;
    this.clearForceBidTimer();
    const R = this.ensureView(
      state.propagated,
      state.num_decks,
      state.game_mode,
    );
    const { rank, suit } = parseTrump(state.trump);
    R.rank = rank;
    R.T = new Trump(rank, suit, policyFromHouse(R.H));
    R.landlord = this.players.findIndex((p) => p.id === state.landlord);
    R.openSeat = this.openingRound;
    R.ksize = state.kitty_size;
    const mode = gameModeInfo(state.game_mode);
    R.phase = state.finalized ? (mode.ff ? "call" : "play") : "bury";
    const exchangerSeat = this.players.findIndex(
      (p) => p.id === state.exchanger,
    );
    // Whoever holds the kitty buries it; after a theft that is not the landlord.
    if (exchangerSeat >= 0) R.burier = exchangerSeat;
    else if (R.burier < 0) R.burier = R.landlord;
    R.turn = state.finalized ? R.landlord : exchangerSeat;
    this.syncDeck(R);
    R.drawn = R.ncards - R.ksize;
    this.updateHands(R, state.hands.hands);
    // The kitty is visible to the landlord; others see redactions.
    R.kitty = new Uint8Array(NCARD);
    if (this.myId === state.landlord) {
      for (const ch of state.kitty) {
        const c = cardCharToId(ch);
        if (c >= 0) R.kitty[c] += 1;
      }
    }
    R.buried = state.kitty_taken ? state.kitty.length : 0;
    for (let s = 0; s < R.n; s++) {
      if (s === R.landlord) R.team[s] = 1;
      else if (!mode.ff) R.team[s] = (s - R.landlord) % 2 === 0 ? 1 : 0;
      else R.team[s] = -1;
    }
    R.nf = mode.numFriends;
    R.called = mode.friends.length;
    R.fcard = mode.friends.map((f) => cardCharToId(f.card));
    R.fskip = mode.friends.map((f) => f.skip);
    R.fseat = mode.friends.map((f) =>
      f.player_id === null
        ? -1
        : this.players.findIndex((p) => p.id === f.player_id),
    );
    this.applyBids(R, state.bids);

    // Act.
    if (!state.finalized && exchangerSeat === this.mySeat) {
      if (state.kitty.length < state.kitty_size) {
        // Bury one card per action, as the server AI driver does.
        const card = this.policy.chooseBury(R);
        this.sendAction({ MoveCardToKitty: cardIdToChar(card) }, "bury");
        return;
      }
      if (!state.kitty_taken) {
        this.sendAction("TakeKitty");
        return;
      }
      this.sendAction("PutDownKitty");
      return;
    }
    if (state.finalized && R.landlord === this.mySeat) {
      if (mode.ff && mode.friends.length < mode.numFriends) {
        const selection = this.policy.chooseFriends(
          R,
          mode.numFriends - mode.friends.length,
        );
        if (selection.length > 0) {
          this.sendAction({
            SetFriends: selection.map((s) => ({
              card: cardIdToChar(s.card),
              initial_skip: s.skip,
            })),
          });
          return;
        }
      }
      this.sendActionSlow("BeginPlay");
    }
  }

  private onPlay(state: PlayState): void {
    this.syncPlayers(state.propagated);
    if (this.myId === null || this.mySeat < 0) return;
    this.clearForceBidTimer();
    const R = this.ensureView(
      state.propagated,
      state.num_decks,
      state.game_mode,
    );
    const firstPlayView = R.phase !== "play";
    const { rank, suit } = parseTrump(state.trump);
    R.phase = "play";
    R.rank = rank;
    R.T = new Trump(rank, suit, policyFromHouse(R.H));
    R.landlord = this.players.findIndex((p) => p.id === state.landlord);
    R.openSeat = this.openingRound;
    // The play state does not name the burier; keep the one the exchange phase
    // recorded, and fall back to the landlord when joining mid-game.
    if (R.burier < 0) R.burier = R.landlord;
    R.ksize = state.kitty.length;
    R.buried = state.kitty.length;
    this.syncDeck(R);
    R.drawn = R.ncards - R.ksize;
    this.updateHands(R, state.hands.hands);
    // Kitty (landlord only).
    R.kitty = new Uint8Array(NCARD);
    if (this.myId === state.landlord) {
      for (const ch of state.kitty) {
        const c = cardCharToId(ch);
        if (c >= 0) R.kitty[c] += 1;
      }
    }
    // Teams.
    const mode = gameModeInfo(state.game_mode);
    R.nf = mode.numFriends;
    const teamIds = new Set(state.landlords_team);
    const allFriendsFound =
      !mode.ff || state.landlords_team.length - 1 >= mode.numFriends;
    for (let s = 0; s < R.n; s++) {
      const id = this.players[s].id;
      if (teamIds.has(id)) R.team[s] = 1;
      else if (!mode.ff || allFriendsFound) R.team[s] = 0;
      else R.team[s] = -1;
    }
    // Friends.
    R.called = mode.friends.length;
    R.fcard = mode.friends.map((f) => cardCharToId(f.card));
    R.fskip = mode.friends.map((f) => f.skip);
    R.fseat = mode.friends.map((f) =>
      f.player_id === null
        ? -1
        : this.players.findIndex((p) => p.id === f.player_id),
    );
    // Points.
    for (let s = 0; s < R.n; s++) {
      const id = this.players[s].id;
      const cards = state.points[String(id)] ?? [];
      let pts = 0;
      for (const ch of cards) {
        const c = cardCharToId(ch);
        if (c >= 0) pts += cardPoints(c);
      }
      R.pts[s] = pts;
      // Throw-penalty fines, assessed by the server per player.
      R.fines[s] = state.penalties[String(id)] ?? 0;
    }
    // Cumulative trackers for plays seen since the last state.
    this.applyNewPlays(R, state, firstPlayView);
    // Current trick fields.
    const trickPlays: [number, number[]][] = state.trick.played_cards.map(
      (p) => [
        this.players.findIndex((pl) => pl.id === p.id),
        cardsFromChars(p.cards),
      ],
    );
    computeTrick(R, trickPlays);
    if (trickPlays.length === 0) {
      const leaderId =
        state.trick.player_queue.length > 0
          ? state.trick.player_queue[0]
          : (state.trick.current_winner ?? state.landlord);
      R.leader = this.players.findIndex((p) => p.id === leaderId);
      R.winner =
        state.trick.current_winner === null
          ? R.leader
          : this.players.findIndex((p) => p.id === state.trick.current_winner);
    }
    R.turn =
      state.trick.player_queue.length > 0
        ? this.players.findIndex((p) => p.id === state.trick.player_queue[0])
        : R.winner;

    // Act.
    if (state.trick.player_queue.length > 0) {
      if (state.trick.player_queue[0] === this.myId) {
        // A finished game keeps a stale queue, and a seat with no cards has
        // no legal play; policies may also return nothing for such a seat.
        // Guessing here would throw inside the websocket handler and silently
        // stop the runner, so stand down instead.
        if (R.hn[this.mySeat] === 0) return;
        const cards = this.policy.choosePlay(R, this.mySeat);
        if (!cards || cards.length === 0) return;
        this.sendPlayDelayed(cards);
      }
      return;
    }
    // Trick complete: the first browser-run AI slot in player order ends it.
    if (this.isFirstBrowserAiSlot()) {
      this.sendActionSlow("EndTrick");
    }
  }

  /**
   * Applies tracker updates for plays that arrived since the last state.
   * `firstView` means we have no prior play memory (fresh game or mid-game
   * join): rebuild from the last trick plus the current one.
   */
  private applyNewPlays(
    R: RoundView,
    state: PlayState,
    firstView: boolean,
  ): void {
    const current = state.trick.played_cards;
    const prev = this.prevPlayed;
    // Normal trick boundary: the completed trick moved to last_trick and the
    // new trick has not started. All its plays were already applied.
    if (
      !firstView &&
      current.length === 0 &&
      prev.length > 0 &&
      state.last_trick &&
      state.last_trick.played_cards.length === prev.length &&
      state.last_trick.played_cards.every(
        (p, i) =>
          p.id === prev[i].id && p.cards.join(",") === prev[i].cards.join(","),
      )
    ) {
      this.prevPlayed = [];
      return;
    }
    let sameTrick = !firstView && prev.length <= current.length;
    if (sameTrick) {
      for (let i = 0; i < prev.length; i++) {
        if (
          prev[i].id !== current[i].id ||
          prev[i].cards.join(",") !== current[i].cards.join(",")
        ) {
          sameTrick = false;
          break;
        }
      }
    }
    if (!sameTrick) {
      if (!firstView) {
        this.log("play history rewind detected; rebuilding card memory");
      } else if (
        current.length > 0 ||
        (state.last_trick?.played_cards.length ?? 0) > 0
      ) {
        this.log("joined mid-game; card memory starts from the last trick");
      }
      R.seen.fill(0);
      for (let s = 0; s < R.n; s++) {
        R.by[s].fill(0);
        R.voids[s].fill(0);
        R.nopair[s].fill(0);
      }
      const rebuild: PlayedCards[] = [
        ...(state.last_trick?.played_cards ?? []),
        ...current,
      ];
      // The last trick and the current trick are separate tricks; apply them
      // one trick at a time so each lead format is computed correctly.
      const lastLen = state.last_trick?.played_cards.length ?? 0;
      if (lastLen > 0) {
        this.applyPlayRange(R, rebuild, 0, lastLen);
      }
      this.applyPlayRange(R, rebuild, lastLen, rebuild.length);
      this.prevPlayed = current.slice();
      return;
    }
    if (current.length > prev.length) {
      // New plays are a suffix of the current trick; the lead format comes
      // from the trick's first play.
      this.applyPlayRange(R, current, prev.length, current.length);
    }
    this.prevPlayed = current.slice();
  }

  /** Applies tracker updates for plays[start..end) of one trick. */
  private applyPlayRange(
    R: RoundView,
    plays: PlayedCards[],
    start: number,
    end: number,
  ): void {
    if (end <= start) return;
    const lead: Format = emptyFormat();
    formatFromPlay(R.T, cardsFromChars(plays[0].cards), lead);
    for (let i = start; i < end; i++) {
      const p = plays[i];
      const seat = this.players.findIndex((pl) => pl.id === p.id);
      if (seat < 0) continue;
      const cards = cardsFromChars(p.cards);
      applyPlayTrackers(R, lead, seat, cards, i === 0);
      // Failed throws: the returned cards were seen by everyone.
      for (const ch of p.bad_throw_cards) {
        const c = cardCharToId(ch);
        if (c >= 0) R.known[seat][c] += 1;
      }
    }
  }

  /**
   * Whether this runner's slot is the first browser-run AI slot in player
   * order (external slots are ended by their own agents).
   */
  private isFirstBrowserAiSlot(): boolean {
    for (const p of this.players) {
      if (!p.ai) continue;
      const ai = p.ai as Record<string, unknown> | string;
      if (
        typeof ai === "object" &&
        ai !== null &&
        ("Browser" in (ai as object) || "Uploaded" in (ai as object))
      ) {
        return p.id === this.myId;
      }
      // Any other slot (an external agent, or a legacy preset from an old
      // state dump): not this runner's responsibility; keep looking.
    }
    return false;
  }

  // ------------------------------------------------------------------- sending

  /**
   * Handles a rejected action. Rejected actions produce no new state, so the
   * runner must react here or the game would wait on us forever: bids are
   * abandoned for the rest of the game, while plays and buries retry with a
   * simple fallback a bounded number of times.
   */
  private onActionError(error: string): void {
    if (this.lastActionKind === "bid") {
      this.bidFailed = true;
      return;
    }
    if (this.fallbackRetries >= 2) {
      this.log(`giving up after repeated rejections: ${error}`);
      return;
    }
    this.fallbackRetries += 1;
    if (this.lastActionKind === "play" && this.mySeat >= 0) {
      // Fall back to the lowest single card in hand.
      const hand = this.view.hand[this.mySeat];
      for (let c = 0; c < NCARD; c++) {
        if (hand[c] > 0) {
          this.log(`play rejected; falling back to single card ${c}`);
          this.sendAction({ PlayCards: [cardIdToChar(c)] }, "play");
          return;
        }
      }
    } else if (this.lastActionKind === "bury" && this.mySeat >= 0) {
      const hand = this.view.hand[this.mySeat];
      for (let c = 0; c < NCARD; c++) {
        if (hand[c] > 0) {
          this.log(`bury rejected; falling back to card ${c}`);
          this.sendAction({ MoveCardToKitty: cardIdToChar(c) }, "bury");
          return;
        }
      }
    }
  }

  private sendAction(
    action: unknown,
    kind: "play" | "bid" | "bury" | "other" = "other",
  ): void {
    if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN)
      return;
    this.lastActionKind = kind;
    // No dedupe window here: each state is processed once and triggers at
    // most one action, and a rejected action produces an error message rather
    // than a new state, so retries only ever happen on fresh states. A time
    // based dedupe would deadlock the game when several opponent actions
    // arrive within the window (states only arrive on actions).
    this.lastActionAt = Date.now();
    this.ws.send(JSON.stringify({ Action: action }));
  }

  /**
   * Sends a decided play after the move delay, so the bot pauses between
   * deciding and acting. A fresh state cancels the pending play (see
   * onMessage): the situation changed, so the bot re-decides on the new
   * state instead of sending a stale action.
   */
  private sendPlayDelayed(cards: number[]): void {
    if (this.stopped || this.pendingDecision) return;
    this.pendingDecision = setTimeout(() => {
      this.pendingDecision = null;
      this.sendAction({ PlayCards: cards.map(cardIdToChar) }, "play");
    }, MOVE_DELAY_MS);
  }

  /** Sends an action after the slow-action delay, mirroring the AI driver. */
  private sendActionSlow(action: unknown): void {
    if (this.pendingAction) return;
    const wait = Math.max(
      0,
      SLOW_ACTION_DELAY_MS - (Date.now() - this.lastActionAt),
    );
    this.pendingAction = setTimeout(() => {
      this.pendingAction = null;
      this.sendAction(action);
    }, wait);
  }
}

/** Backward-compatible alias. */
export { SlotRunner as ShengjiBotRunner };
