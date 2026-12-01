Feature: Login through the real auth bounce

  Scenario: Fresh login with captcha lands on the portal
    Given I start logged out with nothing banked
    When I log in as the active persona
    And I open the portal
    Then I see the welcome message
    And a full login happened
