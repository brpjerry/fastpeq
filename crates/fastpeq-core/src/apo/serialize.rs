//! [`Config`] → text.
//!
//! Modeled lines are emitted in a canonical APO form; [`Line::Raw`] lines are
//! written back exactly as they came in. A `Channel:` directive is injected
//! whenever a line's channel differs from the one currently in effect, which
//! (with the parser) makes `parse(serialize(config)) == config` hold even for
//! left/right-scoped presets. A raw line's channel is the one the last raw
//! `Channel:` line set, or both.

use super::model::{Channel, Config, Filter, Line};
use super::parse::{is_command, raw_channel_directive};
use std::fmt::Write as _;

/// Serialize a configuration to APO text. No trailing newline is added; the
/// writer that ultimately persists `config.txt` is responsible for that.
pub fn serialize(config: &Config) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut emitted = Channel::Both;
    let mut raw_channel = Channel::Both;

    for line in &config.lines {
        let channel = match line {
            Line::Preamp { channel, .. } => Some(channel),
            Line::Filter(filter) => Some(&filter.channel),
            Line::Raw(raw) => match raw_channel_directive(raw) {
                Some(channel) => {
                    raw_channel = channel;
                    emitted = raw_channel.clone(); // the line itself says so
                    None
                }
                None => is_command(raw).then_some(&raw_channel),
            },
        };
        if let Some(channel) = channel
            && *channel != emitted
        {
            lines.push(channel_directive(channel));
            emitted = channel.clone();
        }

        match line {
            Line::Raw(raw) => lines.push(raw.clone()),
            Line::Preamp { gain, .. } => lines.push(format!("Preamp: {} dB", num(*gain))),
            Line::Filter(filter) => lines.push(serialize_filter(filter)),
        }
    }

    lines.join("\n")
}

pub(crate) fn channel_directive(channel: &Channel) -> String {
    match channel {
        Channel::Both => "Channel: L R".to_string(),
        Channel::Left => "Channel: L".to_string(),
        Channel::Right => "Channel: R".to_string(),
        Channel::Other(spec) => format!("Channel: {spec}"),
    }
}

fn serialize_filter(f: &Filter) -> String {
    let mut s = String::new();
    match f.index {
        Some(n) => {
            let _ = write!(s, "Filter {}: ", n);
        }
        None => s.push_str("Filter: "),
    }
    s.push_str(if f.enabled { "ON " } else { "OFF " });
    s.push_str(f.kind.as_token());
    // A slope replaces the Q (the parser won't model a line with both).
    let slope = f.slope.filter(|_| f.kind.takes_slope());
    if let Some(slope) = slope {
        let _ = write!(s, " {} dB", num(slope));
    }
    let _ = write!(s, " Fc {} Hz", num(f.freq));
    if let Some(gain) = f.gain {
        let _ = write!(s, " Gain {} dB", num(gain));
    }
    if let Some(q) = f.q.filter(|_| slope.is_none()) {
        let _ = write!(s, " Q {}", num(q));
    }
    s
}

/// Shortest decimal that parses back to the identical `f64`.
fn num(v: f64) -> String {
    v.to_string()
}
