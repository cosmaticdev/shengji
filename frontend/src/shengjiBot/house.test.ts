import {
  CHOICES,
  PAGE,
  computeScale,
  defaultHouseRules,
  defaultPolicy,
  findingFriends,
  friends,
  houseFromSettings,
  policyFromHouse,
} from "./house";

describe("house rules model", () => {
  it("defaultHouseRules matches house.py PAGE", () => {
    expect(defaultHouseRules()).toEqual({
      friends: 0,
      kitty: null,
      power: false,
      throw_penalty: false,
      bonus: false,
      uncapped: false,
      single_join: false,
      first_bidder: false,
      bidding: "joker",
      joker_bids: "two",
      reinforce: "same",
      kitty_bid: "first",
      friend_cards: "plain",
      protect: "none",
      throw_win: "all",
      tractor_width: 2,
      tractor_length: 2,
      bombs: "never",
      rainbow: 0,
      jacks: false,
      steal: false,
      step: 20,
      step_extra: 0,
      turnover: 2,
      deadzone: 1,
      even_steps: false,
      lowest: [],
      no_small: 0,
      no_big: 0,
    });
    expect(PAGE).toEqual(defaultHouseRules());
  });

  it("choice indices match house.py CHOICES ordering", () => {
    expect(CHOICES.bidding).toEqual(["joker", "suit", "longer"]);
    expect(CHOICES.joker_bids).toEqual(["two", "all", "all-but-one", "never"]);
    expect(CHOICES.reinforce).toEqual(["same", "overturn", "match"]);
    expect(CHOICES.kitty_bid).toEqual(["first", "rank"]);
    expect(CHOICES.friend_cards).toEqual([
      "plain",
      "any",
      "not-highest",
      "no-points",
    ]);
    expect(CHOICES.protect).toEqual([
      "none",
      "longer",
      "tractors",
      "both",
      "all",
    ]);
    expect(CHOICES.throw_win).toEqual(["all", "highest", "longest"]);
    expect(CHOICES.bombs).toEqual(["never", "any", "follow"]);
  });

  it("friends(n) = floor(n/2) - 1", () => {
    expect(friends(4)).toBe(1);
    expect(friends(5)).toBe(1);
    expect(friends(6)).toBe(2);
    expect(friends(8)).toBe(3);
  });
});

describe("policy", () => {
  it("defaultPolicy is all zeros", () => {
    expect(defaultPolicy()).toEqual({
      protect: 0,
      throw_win: 0,
      width: 0,
      length: 0,
      bombs: 0,
      rainbow: 0,
    });
    expect(policyFromHouse(defaultHouseRules())).toEqual(defaultPolicy());
  });

  it("policyFromHouse mirrors house.py trick_rules()", () => {
    const house = {
      ...defaultHouseRules(),
      protect: "both" as const,
      throw_win: "longest" as const,
      tractor_width: 3,
      tractor_length: 4,
      bombs: "follow" as const,
      rainbow: 5,
    };
    expect(policyFromHouse(house)).toEqual({
      protect: 3,
      throw_win: 2,
      width: 1,
      length: 2,
      bombs: 2,
      rainbow: 5,
    });
  });
});

describe("computeScale", () => {
  it("gives step 40, need 80, free 120 at the 2-deck defaults", () => {
    expect(computeScale(defaultHouseRules(), 2)).toEqual({
      step: 40,
      need: 80,
      free: 120,
      even: 0,
    });
  });

  it("applies step, step_extra, turnover and deadzone absolutely", () => {
    const house = {
      ...defaultHouseRules(),
      step: 20,
      step_extra: 5,
      turnover: 3,
      deadzone: 2,
    };
    // step = 2*20 + 5 = 45; need = 45*3 = 135; free = 135 + 45*2 = 225
    expect(computeScale(house, 2)).toEqual({
      step: 45,
      need: 135,
      free: 225,
      even: 0,
    });
    // step = 6*20 + 5 = 125; need = 125*3 = 375; free = 375 + 125*2 = 625
    expect(computeScale(house, 6)).toEqual({
      step: 125,
      need: 375,
      free: 625,
      even: 0,
    });
  });

  it("even follows even_steps", () => {
    expect(
      computeScale({ ...defaultHouseRules(), even_steps: true }, 2).even,
    ).toBe(1);
    expect(computeScale(defaultHouseRules(), 2).even).toBe(0);
  });
});

describe("houseFromSettings", () => {
  it("default settings give PAGE-like defaults, uncapped, bonus per server default", () => {
    expect(houseFromSettings({})).toEqual({
      ...defaultHouseRules(),
      bonus: true, // server default: BonusLevelForSmallerLandlordTeam
      uncapped: true, // the server never caps level deltas
    });
  });

  it("maps bid_policy -> bidding", () => {
    expect(houseFromSettings({ bid_policy: "JokerOrGreaterLength" }).bidding).toBe(
      "joker",
    );
    expect(houseFromSettings({ bid_policy: "JokerOrHigherSuit" }).bidding).toBe(
      "suit",
    );
    expect(houseFromSettings({ bid_policy: "GreaterLength" }).bidding).toBe(
      "longer",
    );
    expect(houseFromSettings({}).bidding).toBe("joker");
  });

  it("maps joker_bid_policy -> joker_bids", () => {
    expect(
      houseFromSettings({ joker_bid_policy: "BothTwoOrMore" }).joker_bids,
    ).toBe("two");
    expect(
      houseFromSettings({ joker_bid_policy: "BothNumDecks" }).joker_bids,
    ).toBe("all");
    expect(
      houseFromSettings({ joker_bid_policy: "LJNumDecksHJNumDecksLessOne" })
        .joker_bids,
    ).toBe("all-but-one");
    expect(
      houseFromSettings({ joker_bid_policy: "Disabled" }).joker_bids,
    ).toBe("never");
  });

  it("maps bid_reinforcement_policy -> reinforce", () => {
    expect(
      houseFromSettings({
        bid_reinforcement_policy: "ReinforceWhileWinning",
      }).reinforce,
    ).toBe("same");
    expect(
      houseFromSettings({
        bid_reinforcement_policy: "OverturnOrReinforceWhileWinning",
      }).reinforce,
    ).toBe("overturn");
    expect(
      houseFromSettings({
        bid_reinforcement_policy: "ReinforceWhileEquivalent",
      }).reinforce,
    ).toBe("match");
  });

  it("maps kitty_bid_policy -> kitty_bid", () => {
    expect(
      houseFromSettings({ kitty_bid_policy: "FirstCard" }).kitty_bid,
    ).toBe("first");
    expect(
      houseFromSettings({ kitty_bid_policy: "FirstCardOfLevelOrHighest" })
        .kitty_bid,
    ).toBe("rank");
  });

  it("maps friend_selection_policy -> friend_cards", () => {
    expect(
      houseFromSettings({ friend_selection_policy: "Unrestricted" })
        .friend_cards,
    ).toBe("plain");
    expect(
      houseFromSettings({ friend_selection_policy: "TrumpsIncluded" })
        .friend_cards,
    ).toBe("any");
    expect(
      houseFromSettings({ friend_selection_policy: "HighestCardNotAllowed" })
        .friend_cards,
    ).toBe("not-highest");
    expect(
      houseFromSettings({ friend_selection_policy: "PointCardNotAllowed" })
        .friend_cards,
    ).toBe("no-points");
  });

  it("maps trick_draw_policy -> protect", () => {
    expect(
      houseFromSettings({ trick_draw_policy: "NoProtections" }).protect,
    ).toBe("none");
    expect(
      houseFromSettings({ trick_draw_policy: "LongerTuplesProtected" })
        .protect,
    ).toBe("longer");
    expect(
      houseFromSettings({ trick_draw_policy: "OnlyDrawTractorOnTractor" })
        .protect,
    ).toBe("tractors");
    expect(
      houseFromSettings({
        trick_draw_policy: "LongerTuplesProtectedAndOnlyDrawTractorOnTractor",
      }).protect,
    ).toBe("both");
    expect(
      houseFromSettings({ trick_draw_policy: "NoFormatBasedDraw" }).protect,
    ).toBe("all");
  });

  it("maps throw_evaluation_policy -> throw_win", () => {
    expect(
      houseFromSettings({ throw_evaluation_policy: "All" }).throw_win,
    ).toBe("all");
    expect(
      houseFromSettings({ throw_evaluation_policy: "Highest" }).throw_win,
    ).toBe("highest");
    expect(
      houseFromSettings({ throw_evaluation_policy: "TrickUnitLength" })
        .throw_win,
    ).toBe("longest");
  });

  it("maps bomb_policy -> bombs", () => {
    expect(houseFromSettings({ bomb_policy: "NoBombs" }).bombs).toBe("never");
    expect(houseFromSettings({ bomb_policy: "AllowBombs" }).bombs).toBe("any");
    expect(
      houseFromSettings({ bomb_policy: "AllowBombsSuitFollowing" }).bombs,
    ).toBe("follow");
  });

  it("maps the on/off switches", () => {
    const house = houseFromSettings({
      kitty_penalty: "Power",
      throw_penalty: "TenPointsPerAttempt",
      multiple_join_policy: "NoDoubleJoin",
      first_landlord_selection_policy: "ByFirstBid",
      jack_variation: "SingleJack",
      kitty_theft_policy: "AllowKittyTheft",
    });
    expect(house.power).toBe(true);
    expect(house.throw_penalty).toBe(true);
    expect(house.single_join).toBe(true);
    expect(house.first_bidder).toBe(true);
    expect(house.jacks).toBe(true);
    expect(house.steal).toBe(true);

    const defaults = houseFromSettings({});
    expect(defaults.power).toBe(false);
    expect(defaults.throw_penalty).toBe(false);
    expect(defaults.single_join).toBe(false);
    expect(defaults.first_bidder).toBe(false);
    expect(defaults.jacks).toBe(false);
    expect(defaults.steal).toBe(false);

    // Explicit server-default values also map to off.
    const explicit = houseFromSettings({
      kitty_penalty: "Times",
      throw_penalty: "None",
      multiple_join_policy: "Unrestricted",
      first_landlord_selection_policy: "ByWinningBid",
      jack_variation: "Disabled",
      kitty_theft_policy: "NoKittyTheft",
    });
    expect(explicit.power).toBe(false);
    expect(explicit.throw_penalty).toBe(false);
    expect(explicit.single_join).toBe(false);
    expect(explicit.first_bidder).toBe(false);
    expect(explicit.jacks).toBe(false);
    expect(explicit.steal).toBe(false);
  });

  it("maps game_mode -> friends and the findingFriends flag", () => {
    expect(findingFriends({})).toBe(false);
    expect(findingFriends({ game_mode: "Tractor" })).toBe(false);
    expect(
      findingFriends({ game_mode: { FindingFriends: { num_friends: 2 } } }),
    ).toBe(true);

    expect(houseFromSettings({ game_mode: "Tractor" }).friends).toBe(0);
    expect(
      houseFromSettings({ game_mode: { FindingFriends: { num_friends: 2 } } })
        .friends,
    ).toBe(2);
    // num_friends null: server default, modeled as friends(n) = n//2 - 1.
    expect(
      houseFromSettings({ game_mode: { FindingFriends: { num_friends: null } } })
        .friends,
    ).toBe(0);
  });

  it("maps kitty_size -> kitty", () => {
    expect(houseFromSettings({}).kitty).toBe(null);
    expect(houseFromSettings({ kitty_size: null }).kitty).toBe(null);
    expect(houseFromSettings({ kitty_size: 8 }).kitty).toBe(8);
  });

  it("maps special_decks -> lowest/no_small/no_big", () => {
    const house = houseFromSettings({
      special_decks: [
        { exclude_small_joker: true, exclude_big_joker: false, min: "5" },
        { exclude_small_joker: false, exclude_big_joker: true, min: "2" },
        { exclude_small_joker: false, exclude_big_joker: false, min: "A" },
      ],
    });
    expect(house.no_small).toBe(1);
    expect(house.no_big).toBe(1);
    // "5" -> rank 3 and "A" -> rank 12; "2" (rank 0) is dropped; sorted.
    expect(house.lowest).toEqual([3, 12]);

    const defaults = houseFromSettings({});
    expect(defaults.no_small).toBe(0);
    expect(defaults.no_big).toBe(0);
    expect(defaults.lowest).toEqual([]);
  });

  it("maps tractor_requirements and compound_formats.rainbows", () => {
    const house = houseFromSettings({
      tractor_requirements: { min_count: 3, min_length: 4 },
      compound_formats: { rainbows: 5 },
    });
    expect(house.tractor_width).toBe(3);
    expect(house.tractor_length).toBe(4);
    expect(house.rainbow).toBe(5);

    expect(houseFromSettings({}).tractor_width).toBe(2);
    expect(houseFromSettings({}).tractor_length).toBe(2);
    expect(houseFromSettings({}).rainbow).toBe(0);
    expect(
      houseFromSettings({ compound_formats: { rainbows: null } }).rainbow,
    ).toBe(0);
  });

  it("maps game_scoring_parameters", () => {
    const house = houseFromSettings({
      game_scoring_parameters: {
        step_size_per_deck: 25,
        num_steps_to_non_landlord_turnover: 3,
        deadzone_size: 2,
        truncate_zero_crossing_window: false,
        bonus_level_policy: "NoBonusLevel",
      },
    });
    expect(house.step).toBe(25);
    expect(house.turnover).toBe(3);
    expect(house.deadzone).toBe(2);
    expect(house.even_steps).toBe(true);
    expect(house.bonus).toBe(false);
  });

  it("inverts truncate_zero_crossing_window into even_steps", () => {
    // Server default true -> even_steps false.
    expect(houseFromSettings({}).even_steps).toBe(false);
    expect(
      houseFromSettings({
        game_scoring_parameters: { truncate_zero_crossing_window: true },
      }).even_steps,
    ).toBe(false);
    expect(
      houseFromSettings({
        game_scoring_parameters: { truncate_zero_crossing_window: false },
      }).even_steps,
    ).toBe(true);
  });

  it("reads step_adjustments keyed by the deck count", () => {
    const settings = {
      num_decks: 6,
      game_scoring_parameters: { step_adjustments: { "6": 5, "2": -5 } },
    };
    expect(houseFromSettings(settings).step_extra).toBe(5);
    expect(houseFromSettings(settings, 2).step_extra).toBe(-5);
    expect(
      houseFromSettings(
        { game_scoring_parameters: { step_adjustments: { "4": 10 } } },
        4,
      ).step_extra,
    ).toBe(10);
    // No deck count known and no explicit argument -> 0.
    expect(
      houseFromSettings({
        game_scoring_parameters: { step_adjustments: { "2": 5 } },
      }).step_extra,
    ).toBe(0);
    expect(houseFromSettings({}).step_extra).toBe(0);
  });

  it("derives the deck count from the player count like the server", () => {
    const settings = {
      players: [{}, {}, {}, {}],
      game_scoring_parameters: { step_adjustments: { "2": 5 } },
    };
    expect(houseFromSettings(settings).step_extra).toBe(5);
  });

  it("uncapped is always true, whatever the settings", () => {
    expect(houseFromSettings({}).uncapped).toBe(true);
    expect(
      houseFromSettings({
        game_scoring_parameters: { bonus_level_policy: "NoBonusLevel" },
      }).uncapped,
    ).toBe(true);
  });
});
