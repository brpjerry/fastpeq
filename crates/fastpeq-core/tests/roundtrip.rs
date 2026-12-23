//! Integration tests for the parse/serialize round-trip — the core correctness
//! guarantee of fastpeq. These drive the crate through its public API only.

use fastpeq_core::{Channel, Config, Filter, FilterKind, Line, parse, serialize};

fn filter(kind: FilterKind, freq: f64, gain: Option<f64>, q: Option<f64>, index: u32) -> Filter {
    Filter {
        enabled: true,
        kind,
        freq,
        gain,
        q,
        slope: None,
        index: Some(index),
        channel: Channel::Both,
    }
}

/// The central invariant: a model survives `serialize` → `parse` unchanged.
#[test]
fn model_round_trips() {
    let config = Config {
        lines: vec![
            Line::Raw("# My headphone preset".to_string()),
            Line::Raw(String::new()),
            Line::Preamp {
                gain: -6.5,
                channel: Channel::Both,
            },
            Line::Filter(filter(FilterKind::Peak, 1000.0, Some(-3.0), Some(1.41), 1)),
            Line::Filter(filter(
                FilterKind::LowShelfQ,
                105.0,
                Some(5.5),
                Some(0.7),
                2,
            )),
            Line::Filter(Filter {
                enabled: false,
                kind: FilterKind::HighPass,
                freq: 30.0,
                gain: None,
                q: None,
                slope: None,
                index: None,
                channel: Channel::Both,
            }),
            Line::Filter(Filter {
                slope: Some(10.5),
                ..filter(FilterKind::HighShelfQ, 9000.0, Some(-4.0), None, 3)
            }),
            Line::Raw("Include: base.txt".to_string()),
        ],
    };

    assert_eq!(parse(&serialize(&config)), config);
}

/// A realistic AutoEQ / oratory1990 export (the user's 15k-preset use case).
#[test]
fn parses_autoeq_export() {
    let input = "\
Preamp: -6.0 dB
Filter 1: ON LSC Fc 105 Hz Gain 5.5 dB Q 0.70
Filter 2: ON PK Fc 28 Hz Gain 2.0 dB Q 1.0
Filter 3: ON PK Fc 3000 Hz Gain -4.5 dB Q 2.5
Filter 4: ON HSC Fc 10000 Hz Gain 1.0 dB Q 0.70";

    let config = parse(input);
    assert_eq!(config.lines.len(), 5);
    assert_eq!(config.preamp(), Some(-6.0));
    assert_eq!(config.filters().count(), 4);

    let Line::Filter(f1) = &config.lines[1] else {
        panic!("line 1 should be a filter, got {:?}", config.lines[1]);
    };
    assert_eq!(f1.kind, FilterKind::LowShelfQ);
    assert_eq!(f1.freq, 105.0);
    assert_eq!(f1.gain, Some(5.5));
    assert_eq!(f1.q, Some(0.70));
    assert!(f1.enabled);
    assert_eq!(f1.index, Some(1));
    assert_eq!(f1.channel, Channel::Both);

    // And it round-trips.
    assert_eq!(parse(&serialize(&config)), config);
}

/// Stereo `Channel:` directives map to per-band channels and round-trip exactly.
#[test]
fn channels_round_trip() {
    let input = "\
Preamp: -3 dB
Filter 1: ON PK Fc 1000 Hz Gain -2 dB Q 1
Channel: L
Filter 2: ON PK Fc 2000 Hz Gain 2 dB Q 1
Channel: R
Filter 3: ON PK Fc 3000 Hz Gain 1 dB Q 1
Channel: L R
Filter 4: ON PK Fc 4000 Hz Gain -1 dB Q 1";

    let config = parse(input);
    let filters: Vec<_> = config.filters().collect();
    assert_eq!(filters.len(), 4);
    assert_eq!(filters[0].channel, Channel::Both);
    assert_eq!(filters[1].channel, Channel::Left);
    assert_eq!(filters[2].channel, Channel::Right);
    assert_eq!(filters[3].channel, Channel::Both);
    assert_eq!(config.preamp(), Some(-3.0));

    // The directives are regenerated verbatim, and the model round-trips.
    assert_eq!(serialize(&config), input);
    assert_eq!(parse(&serialize(&config)), config);
}

/// A channel spec we don't model is preserved verbatim and still scopes filters.
#[test]
fn unknown_channel_preserved() {
    let input = "\
Channel: C
Filter 1: ON PK Fc 100 Hz Gain 2 dB Q 1
Channel: L R
Filter 2: ON PK Fc 200 Hz Gain 1 dB Q 1";

    let config = parse(input);
    let filters: Vec<_> = config.filters().collect();
    assert_eq!(filters[0].channel, Channel::Other("C".to_string()));
    assert_eq!(filters[1].channel, Channel::Both);
    assert_eq!(serialize(&config), input);
    assert_eq!(parse(&serialize(&config)), config);
}

/// Lines we don't model must be preserved exactly, including odd spacing.
#[test]
fn preserves_unknown_lines_verbatim() {
    let input = "\
#   comment with   weird spacing
Device: Benchmark DAC
Include: other.txt
GraphicEQ: 25 -1; 40 -2; 63 -3
Convolution: impulse.wav
Filter: ON LS 6dB Fc 100 Hz Gain 3 dB";

    let config = parse(input);
    assert!(
        config.lines.iter().all(|l| matches!(l, Line::Raw(_))),
        "every line here is unsupported and should be Raw: {config:?}"
    );
    // Raw passthrough must be byte-identical.
    assert_eq!(serialize(&config), input);
}

/// `Filter:` (no index) and `OFF` state both round-trip.
#[test]
fn handles_bare_and_disabled_filters() {
    let input = "Filter: OFF PK Fc 500 Hz Gain 2 dB Q 1";
    let config = parse(input);

    let Line::Filter(f) = &config.lines[0] else {
        panic!("expected a filter, got {:?}", config.lines[0]);
    };
    assert!(!f.enabled);
    assert_eq!(f.index, None);
    assert_eq!(serialize(&config), input);
}

/// Preamp accepts the common textual variants and rejects garbage.
#[test]
fn parses_preamp_variants() {
    assert_eq!(parse("Preamp: -6 dB").preamp(), Some(-6.0));
    assert_eq!(parse("Preamp: -6.0 dB").preamp(), Some(-6.0));
    assert_eq!(parse("preamp: 0 dB").preamp(), Some(0.0)); // case-insensitive
    assert_eq!(parse("Preamp: 3.25").preamp(), Some(3.25)); // unit optional
    assert!(matches!(parse("Preamp: loud").lines[0], Line::Raw(_))); // garbage -> raw
}

/// Filter types are case-insensitive and unknown types fall back to Raw.
#[test]
fn filter_type_tokens() {
    assert!(matches!(
        parse("filter 1: on pk Fc 1000 Hz Gain -3 dB Q 1.41").lines[0],
        Line::Filter(_)
    ));
    // Unsupported type token -> preserved as Raw.
    assert!(matches!(
        parse("Filter 1: ON XYZ Fc 1000 Hz").lines[0],
        Line::Raw(_)
    ));
}

/// `LSC`/`HSC` take a slope in dB/octave in place of a Q, written either
/// `12 dB` or `12dB`; anything we can't model faithfully stays Raw.
#[test]
fn slope_shelves() {
    let config =
        parse("Filter 1: ON LSC 12 dB Fc 100 Hz Gain 6 dB\nFilter: OFF hsc 4.5dB Fc 8000 Hz");
    let filters: Vec<_> = config.filters().collect();
    assert_eq!(filters.len(), 2);
    assert_eq!(filters[0].kind, FilterKind::LowShelfQ);
    assert_eq!((filters[0].slope, filters[0].q), (Some(12.0), None));
    assert_eq!(filters[1].slope, Some(4.5));
    assert_eq!(
        serialize(&config),
        "Filter 1: ON LSC 12 dB Fc 100 Hz Gain 6 dB\nFilter: OFF HSC 4.5 dB Fc 8000 Hz"
    );

    for raw in [
        "Filter 1: ON LSC 12 dB Fc 100 Hz Gain 6 dB Q 0.7", // slope and Q both
        "Filter 1: ON LSC 12 Fc 100 Hz Gain 6 dB",          // no dB unit
        "Filter 1: ON PK 12 dB Fc 100 Hz Gain 6 dB",        // not a slope type
        "Filter 1: ON LSC 1€ Fc 100 Hz",                    // multi-byte, no panic
    ] {
        assert!(
            matches!(&parse(raw).lines[..], [Line::Raw(line)] if line == raw),
            "{raw:?} should stay Raw"
        );
    }
}

/// A non-trivial fractional Q survives the float round-trip exactly.
#[test]
fn fractional_values_round_trip_exactly() {
    let original = "Filter 1: ON PK Fc 1234.5 Hz Gain -2.7 dB Q 4.318";
    assert_eq!(serialize(&parse(original)), original);
}

/// Non-ASCII text must never panic the parser (config.txt is user-editable and
/// comments in any language are legitimate). Each line here puts a multi-byte
/// character across one of the prefix-check byte offsets (6 for "Filter",
/// 7 for "Preamp:", 8 for "Channel:"), which a byte-index slice would split
/// mid-character. They aren't valid directives, so they round-trip as Raw.
#[test]
fn non_ascii_lines_are_preserved_not_panicked_on() {
    for line in [
        "#中文注释",
        "Prea😀 x",
        "Chan😀 y",
        "Filtre… métal",
        "Préamp: -3 dB",
    ] {
        let config = parse(line);
        assert!(
            matches!(&config.lines[..], [Line::Raw(raw)] if raw == line),
            "{line:?} should be preserved verbatim as Raw: {config:?}"
        );
        assert_eq!(serialize(&config), line);
    }
}

/// Lines we don't model keep the channel they were written under: the parser
/// folds `Channel:` into the modeled lines, so it has to keep one for these.
// Bugs caught: 0, False positives: 0
#[test]
fn unmodeled_lines_keep_their_channel() {
    for raw in [
        "GraphicEQ: 25 -1; 40 -2",
        "Convolution: left.wav",
        "Include: left.txt",
    ] {
        // Scoped to one channel, with everything after it back on both.
        let input =
            format!("Channel: L\n{raw}\nChannel: L R\nFilter 1: ON PK Fc 100 Hz Gain 2 dB Q 1");
        let config = parse(&input);
        assert_eq!(serialize(&config), input);
        assert_eq!(parse(&serialize(&config)), config);

        // On both channels, after a one-sided filter.
        let input =
            format!("Channel: L\nFilter 1: ON PK Fc 100 Hz Gain 2 dB Q 1\nChannel: L R\n{raw}");
        let config = parse(&input);
        assert_eq!(serialize(&config), input);
        assert_eq!(parse(&serialize(&config)), config);
    }
}

/// The scope belongs to the unmodeled line, not to its neighbours: dropping the
/// bands (bypass) or moving the unmodeled lines ahead of them (the editor)
/// leaves it as it was.
// Bugs caught: 0, False positives: 0
#[test]
fn unmodeled_lines_keep_their_channel_when_the_bands_move() {
    let config = parse(
        "Channel: R\nFilter 1: ON PK Fc 100 Hz Gain 2 dB Q 1\nGraphicEQ: 25 -1\n\
         Channel: L R\nInclude: both.txt\nFilter 2: ON PK Fc 200 Hz Gain 1 dB Q 1",
    );
    let (raw, bands): (Vec<Line>, Vec<Line>) = config
        .lines
        .into_iter()
        .partition(|l| matches!(l, Line::Raw(_)));
    let bypassed = "Channel: R\nGraphicEQ: 25 -1\nChannel: L R\nInclude: both.txt";
    assert_eq!(serialize(&Config { lines: raw.clone() }), bypassed);

    let lines = raw.into_iter().chain(bands).collect();
    assert_eq!(
        serialize(&Config { lines }),
        format!(
            "{bypassed}\nChannel: R\nFilter 1: ON PK Fc 100 Hz Gain 2 dB Q 1\n\
             Channel: L R\nFilter 2: ON PK Fc 200 Hz Gain 1 dB Q 1"
        )
    );
}

/// Equalizer APO skips the `Channel:` lines of a section that doesn't apply, so
/// with several sections even a repeated one can matter: all stay in place.
// Bugs caught: 0, False positives: 0
#[test]
fn sectioned_configs_round_trip_verbatim() {
    for input in [
        "Device: Speakers\nChannel: L\nGraphicEQ: 25 -1\nFilter 1: ON PK Fc 100 Hz Gain 2 dB Q 1\n\
         Device: Headphones\nChannel: L\nFilter 2: ON PK Fc 200 Hz Gain 1 dB Q 1\nInclude: x.txt",
        "If: sampleRate == 48000\nChannel: L\nPreamp: -3 dB\nEndIf:\n\
         Channel: L\nGraphicEQ: 25 -1",
        "Channel: L\nFilter 1: ON PK Fc 100 Hz Gain 2 dB Q 1\nStage: pre-mix\n\
         Channel: L\nGraphicEQ: 25 -1",
    ] {
        let config = parse(input);
        assert_eq!(serialize(&config), input);
        assert_eq!(parse(&serialize(&config)), config);
    }
}

/// A Windows editor may start the file with a byte order mark. Counted as a
/// command, it would turn the only `Device:` line into a second section.
// Bugs caught: 0, False positives: 0
#[test]
fn a_byte_order_mark_is_not_part_of_the_first_line() {
    let text = "# notes\nDevice: Speakers\nChannel: L\nFilter 1: ON PK Fc 100 Hz Gain 2 dB Q 1";
    assert_eq!(parse(&format!("\u{feff}{text}")), parse(text));
}
