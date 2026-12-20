// Realistic templates and target funding ratios for deterministic master data generation.
// Every transaction, update, comment, notification, and bookmark ties back to real users & campaigns.

module.exports = {
  // Target completion ratio per campaign key so grids & charts have natural variety.
  targetFundingRatio: {
    // Education
    abc_early_literacy: 0.78,
    girls_scholarship_fund: 0.64,
    books_not_scrap: 0.56,
    no_child_labour_bridge: 1.06,
    rural_backpack_drive: 0.71,
    open_community_library: 1.12,
    first_gen_mentorship: 0.34,
    // Health
    midday_child_nutrition: 0.74,
    food_rescue_pantries: 0.52,
    heart_screening_camps: 0.84,
    frontline_mental_health: 1.04,
    pediatric_recovery_fund: 0.48,
    maternal_newborn_lifeline: 1.08,
    // Environment
    urban_garden_microgrants: 0.62,
    protect_water_watershed: 0.69,
    native_canopy_restoration: 0.58,
    deforestation_watch: 0.44,
    clean_air_sensors: 1.05,
    // Technology
    ai_robotics_youth_lab: 0.68,
    open_creator_toolkit: 0.41,
    tech_repair_helpdesk: 1.09,
    ewaste_green_tech: 0.54,
    // Community
    riverside_community_kitchen: 0.82,
    winter_relief_box: 0.49,
    volunteer_civic_hub: 0.61,
    rural_toy_material_drive: 0.37,
    peer_mentorship_ladder: 1.03,
    // Arts
    save_youth_arts: 0.67,
    dance_fellowship_fund: 0.55,
    public_wall_murals: 0.39,
    youth_debate_league: 1.07,
    // Other
    emergency_family_relief: 0.46,
    paper_to_rocket_fair: 0.22,
  },

  supportMessages: [
    "So glad to see local work backed with transparent updates.",
    "Wishing the entire volunteer team steady momentum!",
    "Small contribution from our family—keep going.",
    "Thank you for sharing regular photos and milestones.",
    "Happy to support this cause for the upcoming quarter.",
    "Rooting for you to cross the target ahead of deadline!",
    "Shared this campaign link with a few colleagues too.",
    "Really appreciate the clarity on how funds are utilized.",
    "Keep up the meaningful grassroots work.",
    "Thrilled to help unlock the next milestone.",
    "Sending best wishes to every participant involved.",
    "Count me in for future updates as well!",
  ],

  updateTemplates: {
    Education: [
      {
        title: "First batch of learning kits packed",
        body: "Volunteers completed quality checks and sorted notebooks, pencils, and bilingual primers into individual student kits this weekend. Dispatches begin Monday morning.",
      },
      {
        title: "Mid-term attendance check-in",
        body: "Attendance across our participating centers crossed 91% this month. Parents shared that evening revision circles have made homework noticeably easier for first-generation learners.",
      },
    ],
    Health: [
      {
        title: "Equipment & supply verification complete",
        body: "Our medical leads finished inspecting supplies and locking bulk vendor pricing so every rupee stretches further across upcoming community sessions.",
      },
      {
        title: "Latest camp metrics & referrals",
        body: "Over 140 residents were supported in our latest round, with follow-up referrals coordinated smoothly alongside local clinic staff. Thank you for making this possible.",
      },
    ],
    Environment: [
      {
        title: "Site survey & partner clearance logged",
        body: "Field volunteers completed baseline readings and mapped priority zones ahead of the next planting and cleanup weekend.",
      },
      {
        title: "Weekend volunteer drive wrapped up",
        body: "A crew of 34 neighbors pitched in over Sunday morning to install protective guards and record survival tracking points. Updated photos will follow soon.",
      },
    ],
    Technology: [
      {
        title: "Hardware kits tested and imaged",
        body: "All benches passed power, sensor, and software boot checks this week. Open documentation is now organized for students and visiting mentors.",
      },
      {
        title: "Community workshop feedback",
        body: "Participants loved the hands-on troubleshooting track. We are incorporating two requested accessibility guides into the next release.",
      },
    ],
    Community: [
      {
        title: "Weekend dispatch completed smoothly",
        body: "Thanks to everyone who chipped in early, our local hub covered 100% of scheduled stops with extra reserve packs carried for urgent walk-in requests.",
      },
      {
        title: "Vendor ledger & next schedule",
        body: "Dry grain and essential bulk orders are locked for the next four weeks. Volunteer shifts for Saturday sorting are already open.",
      },
    ],
    Arts: [
      {
        title: "Rehearsals & studio prep underway",
        body: "Artists and youth cohorts met this week to finalize scripts, wall layouts, and material lists ahead of the public showcase.",
      },
      {
        title: "Community preview night announced",
        body: "Families and backers are warmly invited to our upcoming open preview session. Thank you for keeping independent local arts accessible.",
      },
    ],
    Other: [
      {
        title: "Committee review guidelines published",
        body: "Our volunteer verification committee finalized a concise checklist to keep rapid-response disbursements transparent and timely.",
      },
    ],
  },

  commentPairs: [
    {
      q: "Will you share a brief breakdown of how the next milestone funds are allocated?",
      a: "Yes! Right after each milestone unlocks we publish an itemized summary in the Updates tab so backers can verify exact vendor costs.",
    },
    {
      q: "Can supporters also volunteer on weekends in addition to contributing?",
      a: "Absolutely—feel free to follow our updates here for upcoming Saturday schedules and open local shift slots.",
    },
    {
      q: "How soon after the campaign closes are final impact notes posted?",
      a: "We post a wrap-up recap within two weeks of completing deliveries, including counts, learnings, and follow-up plans.",
    },
    {
      q: "Do all completed pledges automatically include a downloadable receipt?",
      a: "Yes, Fundora generates a verified PDF invoice in your Dashboard right after Razorpay confirms the payment.",
    },
  ],
};

